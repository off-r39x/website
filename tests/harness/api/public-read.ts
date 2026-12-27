// Test double and rig for API-PUB-001..005 and API-PUB-012 (PR-L2-3), extended with API-PUB-010..011
// (PR-GK-4, SPEC-110 §26.2: listGoods / readGoods and the Goods fixtures) and API-PUB-006..009 (PR-GK-5,
// SPEC-110 §26.3: readKaraokeSales / listKaraokeDaySlots / readKaraokeSlot and the Karaoke fixtures). Test only: a recording stand-in for
// the PublicContentStore port (AppDependencies.publicContent), its DI fault injection and a createApp rig
// built the same way as tests/harness/api/self-profile.ts. Synthetic data only; nothing here is reachable
// from production code.
//
// The row types below are this harness's reading of the C3 repository contract (plan, Implementation steps
// C3): camel-case names taken from the Drizzle columns, timestamps as `YYYY-MM-DDTHH:mm:ss.sssZ` strings,
// `unitAmount` as a decimal string and `hasRemainingCapacity` as a boolean. The service port must accept a
// store of exactly these shapes (checked at compile time where `publicContent` is passed to createApp).
import type { RouteRegistration } from "@off-r39x/security";
import { Hono } from "hono";
import { createApp } from "../../../apps/api/src/api/app.ts";
import type { ApiEnvironment } from "../../../apps/api/src/api/failure.ts";
import { createPublicRoutes } from "../../../apps/api/src/api/routes/public.ts";
import { ROUTES } from "../../../apps/api/src/api/routes.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";

export const WEB = "https://web.example.test";
export const API = "https://api.example.test";
export const BASE = "/api/v1/public";
export const GOOD = "e30.e30.c2ln";
export const BAD = "e30.e30.YmFk";
/** A non-public row carries this prefix in every string; it must never appear in any response. */
export const NONPUBLIC_MARKER = "nonpublic-marker";

export const EVENT_REF = "00000000-0000-4000-8000-0000000000e1";
export const FAQ_REFS = [
  "00000000-0000-4000-8000-0000000000f1",
  "00000000-0000-4000-8000-0000000000f2",
] as const;
export const ANNOUNCEMENT_REFS = [
  "00000000-0000-4000-8000-0000000000a1",
  "00000000-0000-4000-8000-0000000000a2",
] as const;
export const UNKNOWN_ANNOUNCEMENT_REF = "00000000-0000-4000-8000-0000000000a9";
export const OFFERING_REFS = [
  "00000000-0000-4000-8000-0000000000c1",
  "00000000-0000-4000-8000-0000000000c2",
  "00000000-0000-4000-8000-0000000000c3",
  "00000000-0000-4000-8000-0000000000c4",
  "00000000-0000-4000-8000-0000000000c5",
] as const;
export const GOODS_REFS = [
  "00000000-0000-4000-8000-000000000061",
  "00000000-0000-4000-8000-000000000062",
  "00000000-0000-4000-8000-000000000063",
  "00000000-0000-4000-8000-000000000064",
  "00000000-0000-4000-8000-000000000065",
] as const;
export const UNKNOWN_GOODS_REF = "00000000-0000-4000-8000-000000000069";
export const LOGO_REFS = [
  "00000000-0000-4000-8000-0000000000d1",
  "00000000-0000-4000-8000-0000000000d2",
] as const;

/** The six Operations: key, Operation ID, path. */
export const PUBLIC_OPERATIONS = [
  { key: "event", operationId: "API-PUB-001", path: `${BASE}/event` },
  { key: "faqs", operationId: "API-PUB-002", path: `${BASE}/faqs` },
  { key: "announcements", operationId: "API-PUB-003", path: `${BASE}/announcements` },
  {
    key: "announcement",
    operationId: "API-PUB-004",
    path: `${BASE}/announcements/${ANNOUNCEMENT_REFS[0]}`,
  },
  { key: "entryOfferings", operationId: "API-PUB-005", path: `${BASE}/entry-offerings` },
  { key: "sponsorLogos", operationId: "API-PUB-012", path: `${BASE}/sponsor-logos` },
] as const;
export type PublicOperationKey = (typeof PUBLIC_OPERATIONS)[number]["key"];

/** The two Goods Operations (SPEC-110 §26.2): key, Operation ID, path. */
export const GOODS_OPERATIONS = [
  { key: "goods", operationId: "API-PUB-010", path: `${BASE}/goods` },
  { key: "goodsDetail", operationId: "API-PUB-011", path: `${BASE}/goods/${GOODS_REFS[0]}` },
] as const;

/** The Karaoke date every default Karaoke fixture lives on (a business date, Asia/Tokyo). */
export const KARAOKE_DATE = "2030-06-15";
/** A business date with no Slot in the default Karaoke fixtures. */
export const KARAOKE_EMPTY_DATE = "2030-06-20";
export const KARAOKE_SLOT_REFS = [
  "00000000-0000-4000-8000-000000000051",
  "00000000-0000-4000-8000-000000000052",
  "00000000-0000-4000-8000-000000000053",
  "00000000-0000-4000-8000-000000000054",
  "00000000-0000-4000-8000-000000000055",
  "00000000-0000-4000-8000-000000000056",
] as const;
export const UNKNOWN_KARAOKE_SLOT_REF = "00000000-0000-4000-8000-000000000059";

/** The four Karaoke Operations (SPEC-110 §26.3): key, Operation ID, path (default date and Slot). */
export const KARAOKE_OPERATIONS = [
  { key: "karaokeSales", operationId: "API-PUB-006", path: `${BASE}/karaoke/sales` },
  {
    key: "karaokeBuckets",
    operationId: "API-PUB-007",
    path: `${BASE}/karaoke/days/${KARAOKE_DATE}/buckets`,
  },
  {
    key: "karaokeSlots",
    operationId: "API-PUB-008",
    path: `${BASE}/karaoke/days/${KARAOKE_DATE}/slots`,
  },
  {
    key: "karaokeSlotDetail",
    operationId: "API-PUB-009",
    path: `${BASE}/karaoke/slots/${KARAOKE_SLOT_REFS[0]}`,
  },
] as const;

export type PublicEventRowFixture = {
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
export type PublicFaqRowFixture = {
  publicRef: string;
  question: string;
  answer: string;
  sortOrder: number;
};
export type PublicAnnouncementRowFixture = {
  publicRef: string;
  title: string;
  body: string;
  publishedAt: string | null;
};
export type EntryOfferingRowFixture = {
  publicRef: string;
  name: string;
  description: string | null;
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  /** `statement_timestamp() < sales_starts_at`, compared in timestamptz (microseconds) by the same SQL statement. */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, compared in timestamptz (microseconds) by the same SQL statement. */
  salesClosed: boolean;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  hasRemainingCapacity: boolean;
};
export type GoodsRowFixture = {
  publicRef: string;
  name: string;
  description: string | null;
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  salesNotStarted: boolean;
  salesClosed: boolean;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  /** `null`: no Goods Inventory row (API-PUB-GDS-004). */
  hasRemainingCapacity: boolean | null;
};
export type PublicLogoRowFixture = {
  publicRef: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
};

/**
 * The Karaoke Sales Configuration as the repository returns it (PR-GK-5, plan 5.3 and the A-1 supplement). The
 * same row comes back from all three Karaoke reads, also when there is no Slot, because the service validates
 * its values before it answers 404 / an empty list (API-PUB-KRK-006, last sentence). `sale_control_state` is
 * typed as the CHECK allows it; a test casts a value outside the list to prove the 503.
 */
export type KaraokeConfigurationRowFixture = {
  name: string;
  /** bigint as a decimal string (lossless). */
  unitAmount: string;
  currency: string;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or the text of a non-finite value (`infinity`, `-infinity`) as the database sends it. */
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  standardUsageMinutes: number;
  standardMaintenanceMinutes: number;
  /** `statement_timestamp() < sales_starts_at`, judged in the statement that read the row. */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged in the statement that read the row. */
  salesClosed: boolean;
};
/**
 * One Slot as the repository returns it. `state` is the stored text (an unknown value is passed on, not
 * thrown). `paymentWindowTooShort` is `statement_timestamp() >= usage_end - 30 minutes`. `businessDate` and
 * `hour` are `usage_start` in Asia/Tokyo (`null` when the Slot has no business date: a non-finite
 * `usage_start`, or a JST year outside 0001..9999).
 */
export type KaraokeSlotRowFixture = {
  publicRef: string;
  state: "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";
  usageStart: string;
  usageEnd: string;
  paymentWindowTooShort: boolean;
  businessDate: string | null;
  hour: number | null;
};

export type EventResult =
  | { status: "found"; event: PublicEventRowFixture }
  | { status: "none" }
  | { status: "multiple" }
  | { status: "unavailable" };
export type ListResult<Row> =
  | { status: "ok"; items: Row[] }
  | { status: "multiple_events" }
  | { status: "unavailable" };
export type OfferingsResult =
  | { status: "ok"; items: EntryOfferingRowFixture[] }
  | { status: "multiple_events" }
  | { status: "unavailable" };
export type AnnouncementResult =
  | { status: "found"; announcement: PublicAnnouncementRowFixture }
  | { status: "not_found" }
  | { status: "multiple_events" }
  | { status: "unavailable" };

export type GoodsResult =
  | { status: "found"; goods: GoodsRowFixture }
  | { status: "not_found" }
  | { status: "multiple_events" }
  | { status: "unavailable" };

export type KaraokeCountStatus =
  | { status: "no_configuration" }
  | { status: "multiple_events" }
  | { status: "multiple_configurations" }
  | { status: "unavailable" };
/** API-PUB-006: the configuration, the distinct JST business dates of every Slot and whether a Slot has no business date. */
export type KaraokeSalesResult =
  | {
      status: "ok";
      configuration: KaraokeConfigurationRowFixture;
      saleDates: string[];
      /**
       * True when any Slot of the Event has no business date (a non-finite `usage_start`, or a JST date outside
       * years 0001..9999), a non-finite `usage_end` or a `state` outside the four allowed values: the guide reads
       * every Slot (API-PUB-KRK-006, A-2), so one such Slot fails it.
       */
      hasInvalidSlot: boolean;
    }
  | KaraokeCountStatus;
/** API-PUB-007 / 008: the Slots of one business date, in `usage_start ASC, public_ref ASC` order. */
export type KaraokeDaySlotsResult =
  | {
      status: "ok";
      configuration: KaraokeConfigurationRowFixture;
      /** True when any Slot of the Event has no business date, whatever the requested date is. */
      hasUndatableSlot: boolean;
      items: KaraokeSlotRowFixture[];
    }
  | KaraokeCountStatus;
/** API-PUB-009. `not_found` still carries the configuration (the service validates it before it answers 404). */
export type KaraokeSlotResult =
  | {
      status: "found";
      configuration: KaraokeConfigurationRowFixture;
      slot: KaraokeSlotRowFixture;
    }
  | { status: "not_found"; configuration: KaraokeConfigurationRowFixture }
  | KaraokeCountStatus;

/** The port the harness stands in for (plan C3 / C4-2). */
export interface PublicContentStoreFixture {
  readPublicEvent(): Promise<EventResult>;
  listPublishedFaqs(): Promise<ListResult<PublicFaqRowFixture>>;
  listPublishedAnnouncements(): Promise<ListResult<PublicAnnouncementRowFixture>>;
  readPublishedAnnouncement(announcementRef: string): Promise<AnnouncementResult>;
  listEntryOfferings(): Promise<OfferingsResult>;
  listPublishedSponsorLogos(): Promise<ListResult<PublicLogoRowFixture>>;
  listGoods(): Promise<ListResult<GoodsRowFixture>>;
  readGoods(goodsRef: string): Promise<GoodsResult>;
  readKaraokeSales(): Promise<KaraokeSalesResult>;
  /** `date` is a validated `YYYY-MM-DD` business date. */
  listKaraokeDaySlots(date: string): Promise<KaraokeDaySlotsResult>;
  readKaraokeSlot(slotRef: string): Promise<KaraokeSlotResult>;
}

/**
 * Injection points of the recording store (DI only; the production adapter is never patched).
 * `FP.DB.INSIDE_STATEMENT` is a SPEC-170 Fault Point; `PUBLIC.*` are this harness's own injection points,
 * not SPEC-170 Fault Points.
 */
export type PublicFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "PUBLIC.STORE_THROWS"
  | "PUBLIC.MULTIPLE_EVENTS"
  /** Karaoke methods only: two or more Karaoke Sales Configurations (API-PUB-KRK-001). Other methods are unaffected. */
  | "PUBLIC.MULTIPLE_CONFIGURATIONS";
export type StoreMethod = keyof PublicContentStoreFixture;

export interface RecordingPublicContentStore extends PublicContentStoreFixture {
  /** Method names in call order (an argument, when there is one, is in `refs`). */
  readonly calls: StoreMethod[];
  /** The announcement_ref values `readPublishedAnnouncement` received. */
  readonly refs: string[];
  /** The goods_ref values `readGoods` received. */
  readonly goodsRefs: string[];
  /** The business dates `listKaraokeDaySlots` received. */
  readonly karaokeDates: string[];
  /** The slot_ref values `readKaraokeSlot` received. */
  readonly karaokeRefs: string[];
  count(method: StoreMethod): number;
  /** Replace what a method answers (until replaced again). */
  set(data: Partial<StoreData>): void;
  /** Make every method (or only `only`) fail in this way; `undefined` removes the fault. */
  inject(point: PublicFaultPoint | undefined, only?: StoreMethod): void;
}

export interface StoreData {
  event: EventResult;
  faqs: ListResult<PublicFaqRowFixture>;
  announcements: ListResult<PublicAnnouncementRowFixture>;
  announcement: AnnouncementResult;
  offerings: OfferingsResult;
  logos: ListResult<PublicLogoRowFixture>;
  goodsList: ListResult<GoodsRowFixture>;
  goods: GoodsResult;
  karaokeSales: KaraokeSalesResult;
  karaokeDaySlots: KaraokeDaySlotsResult;
  karaokeSlot: KaraokeSlotResult;
}

/** A description longer than 100 code points with a line break: returned whole, also in the list. */
export const GOODS_LONG_DESCRIPTION = `Synthetic goods description\n${"x".repeat(120)}`;
export const DEFAULT_SPONSOR_IMAGE_ORIGINS: readonly string[] = ["https://logos.example.test"];
export const FIXED_NOW = "2030-06-15T00:00:00.000Z";

export const eventRow = (): PublicEventRowFixture => ({
  publicRef: EVENT_REF,
  name: "Synthetic Event 2030",
  summary: "Synthetic summary",
  startsAt: "2030-06-15T03:00:00.000Z",
  endsAt: "2030-06-15T09:30:00.000Z",
  businessTimezone: "Asia/Tokyo",
  venueName: "Synthetic Hall",
  venueDetails: "Synthetic floor 3",
  accessInformation: "Synthetic access guide",
  participantNotices: "Synthetic notice one\nSynthetic notice two",
});
export const eventDto = () => ({
  event_ref: EVENT_REF,
  name: "Synthetic Event 2030",
  summary: "Synthetic summary",
  starts_at: "2030-06-15T03:00:00.000Z",
  ends_at: "2030-06-15T09:30:00.000Z",
  business_timezone: "Asia/Tokyo" as const,
  venue_name: "Synthetic Hall",
  venue_details: "Synthetic floor 3",
  access_information: "Synthetic access guide",
  participant_notices: "Synthetic notice one\nSynthetic notice two",
});
/** An Event whose every nullable column is NULL (BR-EVT-001: nothing is guessed). */
export const unsetEventRow = (): PublicEventRowFixture => ({
  ...eventRow(),
  summary: null,
  startsAt: null,
  endsAt: null,
  venueName: null,
  venueDetails: null,
  accessInformation: null,
  participantNotices: null,
});

export const faqRows = (): PublicFaqRowFixture[] => [
  {
    publicRef: FAQ_REFS[1],
    question: "Synthetic question B",
    answer: "Synthetic answer B",
    sortOrder: -1,
  },
  {
    publicRef: FAQ_REFS[0],
    question: "Synthetic question A",
    answer: "Synthetic answer A",
    sortOrder: 5,
  },
];
export const faqDtos = () => [
  {
    faq_ref: FAQ_REFS[1],
    question: "Synthetic question B",
    answer: "Synthetic answer B",
    sort_order: -1,
  },
  {
    faq_ref: FAQ_REFS[0],
    question: "Synthetic question A",
    answer: "Synthetic answer A",
    sort_order: 5,
  },
];

export const ANNOUNCEMENT_BODY_0 = "Synthetic announcement body\n\n  with   spaces\tand a tab";
export const announcementRows = (): PublicAnnouncementRowFixture[] => [
  {
    publicRef: ANNOUNCEMENT_REFS[0],
    title: "Synthetic title one",
    body: ANNOUNCEMENT_BODY_0,
    publishedAt: "2030-05-02T01:02:03.456Z",
  },
  {
    publicRef: ANNOUNCEMENT_REFS[1],
    title: "Synthetic title two",
    body: "Synthetic short body",
    publishedAt: "2030-05-01T00:00:00.000Z",
  },
];
export const announcementListDtos = () => [
  {
    announcement_ref: ANNOUNCEMENT_REFS[0],
    title: "Synthetic title one",
    published_at: "2030-05-02T01:02:03.456Z",
    excerpt: "Synthetic announcement body with spaces and a tab",
    excerpt_truncated: false,
  },
  {
    announcement_ref: ANNOUNCEMENT_REFS[1],
    title: "Synthetic title two",
    published_at: "2030-05-01T00:00:00.000Z",
    excerpt: "Synthetic short body",
    excerpt_truncated: false,
  },
];
export const announcementDetailDto = () => ({
  announcement_ref: ANNOUNCEMENT_REFS[0],
  title: "Synthetic title one",
  body: ANNOUNCEMENT_BODY_0,
  published_at: "2030-05-02T01:02:03.456Z",
});

/**
 * Five Offerings against FIXED_NOW (2030-06-15T00:00:00.000Z), in the repository's order. Counters are
 * not part of the row: only the boolean `hasRemainingCapacity`.
 */
export const offeringRows = (): EntryOfferingRowFixture[] => [
  {
    publicRef: OFFERING_REFS[0],
    name: "Synthetic ticket not yet on sale",
    description: null,
    unitAmount: "1000",
    currency: "JPY",
    salesStartsAt: "2030-06-16T00:00:00.000Z",
    salesEndsAt: "2030-06-20T00:00:00.000Z",
    salesNotStarted: true,
    salesClosed: false,
    saleControlState: "ENABLED",
    purchaseLimit: 4,
    hasRemainingCapacity: true,
  },
  {
    publicRef: OFFERING_REFS[1],
    name: "Synthetic ticket closed",
    description: "Synthetic description",
    unitAmount: "9007199254740993",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-15T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: true,
    saleControlState: "ENABLED",
    purchaseLimit: 2,
    hasRemainingCapacity: true,
  },
  {
    publicRef: OFFERING_REFS[2],
    name: "Synthetic ticket in period",
    description: null,
    unitAmount: "0",
    currency: "JPY",
    salesStartsAt: "2030-06-15T00:00:00.000Z",
    salesEndsAt: "2030-06-15T00:00:00.001Z",
    salesNotStarted: false,
    salesClosed: false,
    saleControlState: "ENABLED",
    purchaseLimit: 1,
    hasRemainingCapacity: true,
  },
  {
    publicRef: OFFERING_REFS[3],
    name: "Synthetic ticket suspended",
    description: null,
    unitAmount: "1500",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-30T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: false,
    saleControlState: "SUSPENDED",
    purchaseLimit: 3,
    hasRemainingCapacity: true,
  },
  {
    publicRef: OFFERING_REFS[4],
    name: "Synthetic ticket without remaining capacity",
    description: null,
    unitAmount: "2000",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-30T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: false,
    saleControlState: "ENABLED",
    purchaseLimit: 3,
    hasRemainingCapacity: false,
  },
];
/**
 * What API-PUB-005 answers for offeringRows() on the current dev: no Entry purchase Operation
 * (API-PUR-ENTRY-001 / API-PUR-CART-001) is in ROUTES, so an Offering inside its sales period is
 * SALES_STOPPED (SPEC-110 §26.1 API-PUB-005, UCR-110-004). Periods are checked first, so the first two keep
 * their own reasons. When an Entry purchase route is registered these expectations change by the
 * specification (the third, fourth and fifth become AVAILABLE, SALES_STOPPED and SOLD_OUT).
 */
export const offeringDtos = () => [
  {
    offering_ref: OFFERING_REFS[0],
    name: "Synthetic ticket not yet on sale",
    description: null,
    unit_price: { amount: "1000", currency: "JPY" },
    sales_starts_at: "2030-06-16T00:00:00.000Z",
    sales_ends_at: "2030-06-20T00:00:00.000Z",
    purchase_limit: 4,
    availability: "UNAVAILABLE" as const,
    unavailable_reason: "SALES_NOT_STARTED" as const,
  },
  {
    offering_ref: OFFERING_REFS[1],
    name: "Synthetic ticket closed",
    description: "Synthetic description",
    unit_price: { amount: "9007199254740993", currency: "JPY" },
    sales_starts_at: "2030-06-01T00:00:00.000Z",
    sales_ends_at: "2030-06-15T00:00:00.000Z",
    purchase_limit: 2,
    availability: "UNAVAILABLE" as const,
    unavailable_reason: "SALES_CLOSED" as const,
  },
  {
    offering_ref: OFFERING_REFS[2],
    name: "Synthetic ticket in period",
    description: null,
    unit_price: { amount: "0", currency: "JPY" },
    sales_starts_at: "2030-06-15T00:00:00.000Z",
    sales_ends_at: "2030-06-15T00:00:00.001Z",
    purchase_limit: 1,
    availability: "UNAVAILABLE" as const,
    unavailable_reason: "SALES_STOPPED" as const,
  },
  {
    offering_ref: OFFERING_REFS[3],
    name: "Synthetic ticket suspended",
    description: null,
    unit_price: { amount: "1500", currency: "JPY" },
    sales_starts_at: "2030-06-01T00:00:00.000Z",
    sales_ends_at: "2030-06-30T00:00:00.000Z",
    purchase_limit: 3,
    availability: "UNAVAILABLE" as const,
    unavailable_reason: "SALES_STOPPED" as const,
  },
  {
    offering_ref: OFFERING_REFS[4],
    name: "Synthetic ticket without remaining capacity",
    description: null,
    unit_price: { amount: "2000", currency: "JPY" },
    sales_starts_at: "2030-06-01T00:00:00.000Z",
    sales_ends_at: "2030-06-30T00:00:00.000Z",
    purchase_limit: 3,
    availability: "UNAVAILABLE" as const,
    unavailable_reason: "SALES_STOPPED" as const,
  },
];

export const logoRows = (): PublicLogoRowFixture[] => [
  {
    publicRef: LOGO_REFS[0],
    displayName: "Synthetic sponsor one",
    imageUrl: "https://logos.example.test/one.png",
    linkUrl: "https://sponsor.example.test/one",
    sortOrder: 0,
  },
  {
    publicRef: LOGO_REFS[1],
    displayName: "Synthetic sponsor two",
    imageUrl: "https://logos.example.test/two.png",
    linkUrl: null,
    sortOrder: 0,
  },
];
export const logoDtos = () => [
  {
    logo_ref: LOGO_REFS[0],
    display_name: "Synthetic sponsor one",
    image_url: "https://logos.example.test/one.png",
    link_url: "https://sponsor.example.test/one",
    sort_order: 0,
  },
  {
    logo_ref: LOGO_REFS[1],
    display_name: "Synthetic sponsor two",
    image_url: "https://logos.example.test/two.png",
    link_url: null,
    sort_order: 0,
  },
];

/**
 * One Goods for each public sales state at FIXED_NOW with no purchase Operation mounted (this release):
 * not yet on sale, closed, SUSPENDED, ENABLED in period (SALES_STOPPED only because no Goods purchase
 * Operation is registered) and ENABLED in period without remaining stock.
 */
export const goodsRows = (): GoodsRowFixture[] => [
  {
    publicRef: GOODS_REFS[0],
    name: "Synthetic goods not yet on sale",
    description: null,
    unitAmount: "1500",
    currency: "JPY",
    salesStartsAt: "2030-06-16T00:00:00.000Z",
    salesEndsAt: "2030-06-20T00:00:00.000Z",
    salesNotStarted: true,
    salesClosed: false,
    saleControlState: "ENABLED",
    purchaseLimit: 3,
    hasRemainingCapacity: true,
  },
  {
    publicRef: GOODS_REFS[1],
    name: "Synthetic goods closed",
    description: GOODS_LONG_DESCRIPTION,
    unitAmount: "9007199254740993",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-15T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: true,
    saleControlState: "SUSPENDED",
    purchaseLimit: 1,
    hasRemainingCapacity: false,
  },
  {
    publicRef: GOODS_REFS[2],
    name: "Synthetic goods suspended",
    description: "Synthetic",
    unitAmount: "0",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-30T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: false,
    saleControlState: "SUSPENDED",
    purchaseLimit: 2147483647,
    hasRemainingCapacity: true,
  },
  {
    publicRef: GOODS_REFS[3],
    name: "Synthetic goods enabled",
    description: null,
    unitAmount: "2000",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-30T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: false,
    saleControlState: "ENABLED",
    purchaseLimit: 5,
    hasRemainingCapacity: true,
  },
  {
    publicRef: GOODS_REFS[4],
    name: "Synthetic goods sold out",
    description: null,
    unitAmount: "2000",
    currency: "JPY",
    salesStartsAt: "2030-06-01T00:00:00.000Z",
    salesEndsAt: "2030-06-30T00:00:00.000Z",
    salesNotStarted: false,
    salesClosed: false,
    saleControlState: "ENABLED",
    purchaseLimit: 5,
    hasRemainingCapacity: false,
  },
];

/** The reason of each goodsRows() entry in this release (no Goods purchase Operation is registered). */
export const GOODS_REASONS = [
  "SALES_NOT_STARTED",
  "SALES_CLOSED",
  "SALES_STOPPED",
  "SALES_STOPPED",
  "SALES_STOPPED",
] as const;

/** The API-PUB-GDS-002 DTO of a Goods row with the given reason (null: AVAILABLE). */
export const goodsDtoOf = (
  row: GoodsRowFixture,
  reason: (typeof GOODS_REASONS)[number] | "SOLD_OUT" | null,
) => ({
  goods_ref: row.publicRef,
  name: row.name,
  description: row.description,
  unit_price: { amount: row.unitAmount, currency: row.currency },
  sales_starts_at: row.salesStartsAt,
  sales_ends_at: row.salesEndsAt,
  purchase_limit: row.purchaseLimit,
  availability: (reason === null ? "AVAILABLE" : "UNAVAILABLE") as "AVAILABLE" | "UNAVAILABLE",
  unavailable_reason: reason,
});

/** API-PUB-GDS-002 DTOs of goodsRows() in this release. */
export const goodsDtos = () =>
  goodsRows().map((row, index) => goodsDtoOf(row, GOODS_REASONS[index] ?? null));

/** The Karaoke Sales Configuration in its sales period and ENABLED at FIXED_NOW (the sale flags are false). */
export const karaokeConfigurationRow = (): KaraokeConfigurationRowFixture => ({
  name: "Synthetic karaoke",
  unitAmount: "500",
  currency: "JPY",
  salesStartsAt: "2030-06-01T00:00:00.000Z",
  salesEndsAt: "2030-06-30T00:00:00.000Z",
  saleControlState: "ENABLED",
  purchaseLimit: 1,
  standardUsageMinutes: 15,
  standardMaintenanceMinutes: 5,
  salesNotStarted: false,
  salesClosed: false,
});
/** The distinct JST business dates of every Slot of the default Karaoke fixtures (API-PUB-KRK-002). */
export const KARAOKE_SALE_DATES = ["2030-06-15", "2030-06-16"] as const;

const karaokeSlot = (
  index: number,
  state: KaraokeSlotRowFixture["state"],
  usageStart: string,
  usageEnd: string,
  hour: number,
): KaraokeSlotRowFixture => ({
  publicRef: KARAOKE_SLOT_REFS[index] as string,
  state,
  usageStart,
  usageEnd,
  paymentWindowTooShort: false,
  businessDate: KARAOKE_DATE,
  hour,
});
/**
 * Six Slots of KARAOKE_DATE (JST), in `usage_start ASC, public_ref ASC` order: three in hour 10 (AVAILABLE,
 * AVAILABLE, HELD), two in hour 11 (SOLD, SALES_STOPPED) and one at 23:40 JST whose cycle_end (15:00Z) is
 * already the next JST day (hour 23, still KARAOKE_DATE). The row carries no cycle_end, Scope or counter.
 */
export const karaokeSlotRows = (): KaraokeSlotRowFixture[] => [
  karaokeSlot(0, "AVAILABLE", "2030-06-15T01:00:00.000Z", "2030-06-15T01:15:00.000Z", 10),
  karaokeSlot(1, "AVAILABLE", "2030-06-15T01:20:00.000Z", "2030-06-15T01:35:00.000Z", 10),
  karaokeSlot(2, "HELD", "2030-06-15T01:40:00.000Z", "2030-06-15T01:55:00.000Z", 10),
  karaokeSlot(3, "SOLD", "2030-06-15T02:00:00.000Z", "2030-06-15T02:15:00.000Z", 11),
  karaokeSlot(4, "SALES_STOPPED", "2030-06-15T02:20:00.000Z", "2030-06-15T02:35:00.000Z", 11),
  karaokeSlot(5, "AVAILABLE", "2030-06-15T14:40:00.000Z", "2030-06-15T14:55:00.000Z", 23),
];

export type KaraokeSlotReason =
  | "HELD"
  | "SOLD"
  | "SALES_STOPPED"
  | "SALES_NOT_STARTED"
  | "SALES_CLOSED"
  | "PAYMENT_WINDOW_TOO_SHORT";

/**
 * The reason of each karaokeSlotRows() entry in this release: no Karaoke purchase Operation (API-PUR-KRK-001) is
 * registered, so every Slot that is not HELD or SOLD is SALES_STOPPED whatever the period says (SPEC-110 §27,
 * API-PUB-KRK-004 (3), UCR-110-004). When that route is registered these expectations change by the
 * specification (the AVAILABLE ones become AVAILABLE).
 */
export const KARAOKE_SLOT_REASONS = [
  "SALES_STOPPED",
  "SALES_STOPPED",
  "HELD",
  "SOLD",
  "SALES_STOPPED",
  "SALES_STOPPED",
] as const;

/** The §27 Slot DTO of a row with the given reason (null: AVAILABLE). */
export const karaokeSlotDtoOf = (row: KaraokeSlotRowFixture, reason: KaraokeSlotReason | null) => ({
  slot_ref: row.publicRef,
  usage_start: row.usageStart,
  usage_end: row.usageEnd,
  availability: (reason === null ? "AVAILABLE" : "UNAVAILABLE") as "AVAILABLE" | "UNAVAILABLE",
  unavailable_reason: reason,
});
/** API-PUB-008 DTOs of karaokeSlotRows() in this release. */
export const karaokeSlotDtos = () =>
  karaokeSlotRows().map((row, index) => karaokeSlotDtoOf(row, KARAOKE_SLOT_REASONS[index] ?? null));
/** The API-PUB-009 DTO of a row: the §27 Slot plus the configuration's price and purchase limit. */
export const karaokeSlotDetailDtoOf = (
  row: KaraokeSlotRowFixture,
  reason: KaraokeSlotReason | null,
) => ({
  ...karaokeSlotDtoOf(row, reason),
  unit_price: { amount: "500", currency: "JPY" },
  purchase_limit: 1,
});
/** API-PUB-007 DTOs for the given reasons of the six rows (default: this release). */
export const karaokeBucketDtos = (
  reasons: readonly (KaraokeSlotReason | null)[] = KARAOKE_SLOT_REASONS,
) => {
  const counts = new Map<number, { total: number; available: number }>();
  for (const [index, row] of karaokeSlotRows().entries()) {
    const entry = counts.get(row.hour as number) ?? { total: 0, available: 0 };
    entry.total += 1;
    if ((reasons[index] ?? null) === null) entry.available += 1;
    counts.set(row.hour as number, entry);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([hour, { total, available }]) => ({
      hour,
      total_count: total,
      available_count: available,
    }));
};
/** The API-PUB-006 DTO of the default configuration with the given reason (null: AVAILABLE). */
export const karaokeSalesDto = (
  reason: "SALES_NOT_STARTED" | "SALES_CLOSED" | "SALES_STOPPED" | null,
  saleDates: readonly string[] = KARAOKE_SALE_DATES,
) => ({
  name: "Synthetic karaoke",
  unit_price: { amount: "500", currency: "JPY" },
  sales_starts_at: "2030-06-01T00:00:00.000Z",
  sales_ends_at: "2030-06-30T00:00:00.000Z",
  purchase_limit: 1,
  standard_usage_minutes: 15,
  standard_maintenance_minutes: 5,
  availability: (reason === null ? "AVAILABLE" : "UNAVAILABLE") as "AVAILABLE" | "UNAVAILABLE",
  unavailable_reason: reason,
  sale_dates: [...saleDates],
});

export const defaultStoreData = (): StoreData => ({
  event: { status: "found", event: eventRow() },
  faqs: { status: "ok", items: faqRows() },
  announcements: { status: "ok", items: announcementRows() },
  announcement: {
    status: "found",
    announcement: announcementRows()[0] as PublicAnnouncementRowFixture,
  },
  offerings: { status: "ok", items: offeringRows() },
  logos: { status: "ok", items: logoRows() },
  goodsList: { status: "ok", items: goodsRows() },
  goods: { status: "found", goods: goodsRows()[0] as GoodsRowFixture },
  karaokeSales: {
    status: "ok",
    configuration: karaokeConfigurationRow(),
    saleDates: [...KARAOKE_SALE_DATES],
    hasInvalidSlot: false,
  },
  karaokeDaySlots: {
    status: "ok",
    configuration: karaokeConfigurationRow(),
    hasUndatableSlot: false,
    items: karaokeSlotRows(),
  },
  karaokeSlot: {
    status: "found",
    configuration: karaokeConfigurationRow(),
    slot: karaokeSlotRows()[0] as KaraokeSlotRowFixture,
  },
});

const KEY_OF: Record<StoreMethod, keyof StoreData> = {
  readPublicEvent: "event",
  listPublishedFaqs: "faqs",
  listPublishedAnnouncements: "announcements",
  readPublishedAnnouncement: "announcement",
  listEntryOfferings: "offerings",
  listPublishedSponsorLogos: "logos",
  listGoods: "goodsList",
  readGoods: "goods",
  readKaraokeSales: "karaokeSales",
  listKaraokeDaySlots: "karaokeDaySlots",
  readKaraokeSlot: "karaokeSlot",
};
const KARAOKE_METHODS: readonly StoreMethod[] = [
  "readKaraokeSales",
  "listKaraokeDaySlots",
  "readKaraokeSlot",
];
const MULTIPLE: Record<keyof StoreData, unknown> = {
  event: { status: "multiple" },
  faqs: { status: "multiple_events" },
  announcements: { status: "multiple_events" },
  announcement: { status: "multiple_events" },
  offerings: { status: "multiple_events" },
  logos: { status: "multiple_events" },
  goodsList: { status: "multiple_events" },
  goods: { status: "multiple_events" },
  karaokeSales: { status: "multiple_events" },
  karaokeDaySlots: { status: "multiple_events" },
  karaokeSlot: { status: "multiple_events" },
};

/** A stub that behaves like the repository contract: it answers what `set` last put in, nothing is written. */
export function createRecordingPublicContentStore(
  initial: Partial<StoreData> = {},
): RecordingPublicContentStore {
  const data: StoreData = { ...defaultStoreData(), ...initial };
  const calls: StoreMethod[] = [];
  const refs: string[] = [];
  const goodsRefs: string[] = [];
  const karaokeDates: string[] = [];
  const karaokeRefs: string[] = [];
  let fault: { point: PublicFaultPoint; only: StoreMethod | undefined } | undefined;
  const answer = <T>(method: StoreMethod): T => {
    calls.push(method);
    if (fault && (fault.only === undefined || fault.only === method)) {
      if (fault.point === "PUBLIC.STORE_THROWS") throw new Error("synthetic public store failure");
      if (fault.point === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" } as T;
      if (fault.point === "PUBLIC.MULTIPLE_CONFIGURATIONS") {
        // Only the Karaoke reads count Karaoke Sales Configurations; the other methods answer as usual.
        if (KARAOKE_METHODS.includes(method)) return { status: "multiple_configurations" } as T;
        return data[KEY_OF[method]] as T;
      }
      return MULTIPLE[KEY_OF[method]] as T;
    }
    return data[KEY_OF[method]] as T;
  };
  return {
    calls,
    refs,
    goodsRefs,
    karaokeDates,
    karaokeRefs,
    count: (method) => calls.filter((c) => c === method).length,
    set: (next) => {
      Object.assign(data, next);
    },
    inject: (point, only) => {
      fault = point === undefined ? undefined : { point, only };
    },
    readPublicEvent: async () => answer<EventResult>("readPublicEvent"),
    listPublishedFaqs: async () => answer("listPublishedFaqs"),
    listPublishedAnnouncements: async () => answer("listPublishedAnnouncements"),
    readPublishedAnnouncement: async (ref) => {
      refs.push(ref);
      return answer<AnnouncementResult>("readPublishedAnnouncement");
    },
    listEntryOfferings: async () => answer("listEntryOfferings"),
    listPublishedSponsorLogos: async () => answer("listPublishedSponsorLogos"),
    listGoods: async () => answer("listGoods"),
    readGoods: async (ref) => {
      goodsRefs.push(ref);
      return answer<GoodsResult>("readGoods");
    },
    readKaraokeSales: async () => answer<KaraokeSalesResult>("readKaraokeSales"),
    listKaraokeDaySlots: async (date) => {
      karaokeDates.push(date);
      return answer<KaraokeDaySlotsResult>("listKaraokeDaySlots");
    },
    readKaraokeSlot: async (ref) => {
      karaokeRefs.push(ref);
      return answer<KaraokeSlotResult>("readKaraokeSlot");
    },
  };
}

export interface PublicReadRigOptions {
  /** Pass no `publicContent` dependency to createApp (fail-closed case). */
  readonly omitPublicContent?: boolean;
  readonly store?: RecordingPublicContentStore;
  /** Mount this store instead of the recording one (for example the real repository on a fake pool). */
  readonly publicContent?: PublicContentStoreFixture;
  readonly overrides?: Record<string, unknown>;
  /**
   * The `purchaseStart` dependency of createApp (plan D-7). Absent by default (no purchase route is registered).
   * Build one with syntheticPurchaseStart() of ./purchase-start-rig.ts (not imported here: that file imports this one).
   */
  readonly purchaseStart?: NonNullable<Parameters<typeof createApp>[0]["purchaseStart"]>;
  /**
   * SPONSOR_IMAGE_ALLOWED_ORIGINS as the API sees it (SPEC-180 section 13.2): the normalized exact HTTPS origins.
   * Default `["https://logos.example.test"]` (the origin of the fixture image_url). `undefined` means the
   * dependency is absent or the setting is invalid: createApp gets no `sponsorImageOrigins`.
   */
  readonly sponsorImageOrigins?: readonly string[] | undefined;
}
export interface PublicReadRig {
  readonly app: ReturnType<typeof createApp>;
  readonly store: RecordingPublicContentStore;
  readonly trs: TestRateLimit;
  /** Rate limit store calls, token verification, directory reads and log events in time order. */
  readonly order: string[];
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  /** Number of token verifications / Principal directory reads (both must stay 0 on a public route). */
  verifications(): number;
  principalReads(): number;
  send(path: string, init?: RequestInit): Promise<Response>;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
}

export function publicReadRig(options: PublicReadRigOptions = {}): PublicReadRig {
  const order: string[] = [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  let verifications = 0;
  let principalReads = 0;
  const store = options.store ?? createRecordingPublicContentStore();
  const trs = createTestRateLimit({ overrides: options.overrides ?? {} });
  const evaluate = trs.store.evaluate.bind(trs.store);
  trs.store.evaluate = async (mode, rules, id) => {
    order.push(`store:${mode}`);
    return evaluate(mode, rules, id);
  };
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      const record = JSON.parse(line) as Record<string, unknown>;
      records.push(record);
      order.push(`log:${String(record.event_name)}`);
    },
  );
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    auth: {
      verifier: {
        verify: async () => {
          verifications += 1;
          order.push("verify");
          return { subject: "00000000-0000-4000-8000-0000000000b1" };
        },
      },
      store: {
        findByAuthSubject: async () => {
          principalReads += 1;
          order.push("db");
          return {
            directory: { authSubject: "00000000-0000-4000-8000-0000000000b1", emailVerified: true },
            profile: null,
            roles: [],
          };
        },
      },
    },
    rateLimit: trs.rateLimit,
    ...(options.purchaseStart ? { purchaseStart: options.purchaseStart } : {}),
    // Spread, so that the file compiles before AppDependencies has `publicContent` (C4-6).
    ...(options.omitPublicContent ? {} : { publicContent: options.publicContent ?? store }),
    // Spread, so that the file compiles before AppDependencies has `sponsorImageOrigins`.
    ...("sponsorImageOrigins" in options
      ? options.sponsorImageOrigins === undefined
        ? {}
        : { sponsorImageOrigins: options.sponsorImageOrigins }
      : { sponsorImageOrigins: DEFAULT_SPONSOR_IMAGE_ORIGINS }),
  });
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(path.startsWith("http") ? path : `${API}${path}`, init, peer());
  return {
    app,
    store,
    trs,
    order,
    records,
    lines,
    verifications: () => verifications,
    principalReads: () => principalReads,
    send,
    get: (path, headers = {}) => send(path, { headers }),
  };
}

export const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;

export const KARAOKE_MOUNTED_REQUEST_ID = "00000000-0000-4000-8000-0000000000f9";

/**
 * A route registry that also holds API-PUR-KRK-001 (the Karaoke purchase start, not in ROUTES in this release).
 * createApp cannot build it (its registry follows the dependencies), so the Karaoke "purchase route mounted"
 * case is exercised on the public route builder directly (UCR-110-004: the sale kinds follow the registry).
 */
export const registryWithKaraokePurchase = (): readonly RouteRegistration[] => [
  ...ROUTES,
  {
    method: "POST",
    path: "/api/v1/self/purchases/karaoke",
    operationId: "API-PUR-KRK-001",
    rateLimitClass: "purchase_checkout",
    resourceReferences: ["slot_ref"],
  } as unknown as RouteRegistration,
];

/**
 * The public routes of createPublicRoutes mounted on a bare Hono app (a request ID is set, nothing else runs:
 * no rate limit, no origin check, no error mapping) with the given registry. Only 200 answers are meaningful here.
 */
export function publicRoutesApp(options: {
  readonly registry: readonly RouteRegistration[];
  readonly store: PublicContentStoreFixture;
}) {
  const app = new Hono<ApiEnvironment>();
  app.use("*", async (c, next) => {
    c.set("requestId", KARAOKE_MOUNTED_REQUEST_ID);
    await next();
  });
  app.route(
    "/",
    createPublicRoutes({
      registry: options.registry,
      app: { publicContent: options.store },
    } as unknown as Parameters<typeof createPublicRoutes>[0]),
  );
  return app;
}
