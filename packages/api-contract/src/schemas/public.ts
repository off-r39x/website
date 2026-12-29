import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema, moneySchema } from "./common.ts";

// SPEC-110 §26 / §26.1 (UCR-110-013) / §26.2 (UCR-110-015) / §26.3 (UCR-110-029) public read contract:
// API-PUB-001..012. Every
// object is strict and every field a required key; nullable columns are `.nullable()`, never optional
// (API-PUB-READ-004). No Internal ID, Publication State, administrative timestamp, counter or check-in
// window is declared, so none can be added without changing the schema (SPEC-110 §9, §55).

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const int32 = z.number().int().min(INT32_MIN).max(INT32_MAX);

/** API-PUB-READ-001: the Query of all six Operations is an empty strict object. */
export const emptyPublicQuerySchema = z.strictObject({});

/**
 * A public read Path reference (SPEC-110 §9 `publicRefInput`): a UUID of any letter case, normalised to
 * the lower-case canonical form. Anything else, including surrounding spaces, the nil UUID and the max
 * UUID, is refused before any read. Shared by API-PUB-004 and API-PUB-011 (and the Karaoke Slot ref).
 */
export const publicRefParamSchema = z
  .string()
  .regex(/^[0-9A-Fa-f-]{36}$/)
  .transform((value) => value.toLowerCase())
  .pipe(lowerCaseUuidSchema);

/** API-PUB-004 Path `announcement_ref`. */
export const announcementRefParamSchema = publicRefParamSchema;
/** API-PUB-011 Path `goods_ref` (SPEC-110 §26.2). */
export const goodsRefParamSchema = publicRefParamSchema;
/** API-PUB-009 Path `slot_ref` (SPEC-110 §26.3, §9 `publicRefInput`). */
export const slotRefParamSchema = publicRefParamSchema;

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysInMonth = (year: number, month: number) =>
  month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;

/**
 * A business date as SPEC-110 §10 Date-only `YYYY-MM-DD` (API-PUB-KRK-002): a real calendar date of year
 * 0001..9999 (PostgreSQL `date` has no year 0, and year 10000 is not a business date). No padding, time part,
 * other separator or surrounding space is accepted and the value is kept as it is. Pure arithmetic, not
 * `Date`, so no runtime date quirk can change the answer.
 */
export const publicBusinessDateParamSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
  });

// The WHATWG URL parser of the runtime (Node and browsers). This package's lib (ES2023) declares no URL
// global, so only the members read here are declared, module-scoped.
declare const URL: new (
  input: string,
) => {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly port: string;
  readonly search: string;
  readonly hash: string;
  readonly hostname: string;
};

// Control characters, whitespace, backslash (read as "/") and the query / fragment markers: refused in
// the text before parsing, since the parser would silently drop or repair some of them.
const UNSAFE_URL_CHARACTERS = /[\s\\?#\p{Cc}]/u;
// "https:host" and "https:/host" parse as https://host/ without a base, but a browser resolves them
// against the page; requiring "https://" keeps the checked URL and the one the browser uses the same.
const HTTPS_AUTHORITY_PREFIX = /^https:\/\//i;
// The authority is the text between "https://" and the first "/" (no "?", "#" or "\" reach this check).
// The parser drops an empty userinfo ("https://@host", "https://:@host"), leaving username and password
// empty, so a userinfo delimiter is refused here, before parsing. An "@" in the path is not userinfo.
const AUTHORITY_WITH_USERINFO = /^https:\/\/[^/]*@/i;

/**
 * SEC-WEB-026: an absolute HTTPS URL parsed as WHATWG URL. No userinfo, no port other than 443 (the
 * parser normalises 443 away), no query or fragment, no IP literal, no `localhost` / `*.localhost` /
 * `*.local` host, no control character. The host is the parser's normalised ASCII form (lower case,
 * punycode, IPv4 in dotted decimal, so `0x7f.1` and `2130706433` are caught as IP literals). The same
 * rule as the Web's sponsor area model; the image origin is checked against the
 * environment allowlist (`SPONSOR_IMAGE_ALLOWED_ORIGINS`, the CSP's `img-src`) by the API service, not by this schema.
 */
export function isSponsorLogoUrl(value: string): boolean {
  if (UNSAFE_URL_CHARACTERS.test(value) || !HTTPS_AUTHORITY_PREFIX.test(value)) return false;
  if (AUTHORITY_WITH_USERINFO.test(value)) return false;
  let url: InstanceType<typeof URL>;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "" || url.port !== "") return false;
  if (url.search !== "" || url.hash !== "") return false;
  const host = url.hostname;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host)) return false; // no IPv6 literal, no escapes
  if (/^\d+(?:\.\d+){3}$/.test(host)) return false; // IPv4 literal
  return !(host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local"));
}

const httpsUrlSchema = z.string().refine(isSponsorLogoUrl);

/** API-PUB-001. */
export const publicEventSchema = z.strictObject({
  event_ref: lowerCaseUuidSchema,
  name: z.string(),
  summary: z.string().nullable(),
  starts_at: isoUtcTimestampSchema.nullable(),
  ends_at: isoUtcTimestampSchema.nullable(),
  business_timezone: z.literal("Asia/Tokyo"),
  venue_name: z.string().nullable(),
  venue_details: z.string().nullable(),
  access_information: z.string().nullable(),
  participant_notices: z.string().nullable(),
});
export type PublicEvent = z.infer<typeof publicEventSchema>;

/** API-PUB-002. `sort_order` has no database CHECK, so a negative value is valid. */
export const publicFaqListSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      faq_ref: lowerCaseUuidSchema,
      question: z.string(),
      answer: z.string(),
      sort_order: int32,
    }),
  ),
});
export type PublicFaqList = z.infer<typeof publicFaqListSchema>;

/** API-PUB-003. No `body`: the list carries the server-made `excerpt` (API-PUB-003 Excerpt). */
export const publicAnnouncementListSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      announcement_ref: lowerCaseUuidSchema,
      title: z.string(),
      published_at: isoUtcTimestampSchema,
      excerpt: z.string(),
      excerpt_truncated: z.boolean(),
    }),
  ),
});
export type PublicAnnouncementList = z.infer<typeof publicAnnouncementListSchema>;

/** API-PUB-004. */
export const publicAnnouncementSchema = z.strictObject({
  announcement_ref: lowerCaseUuidSchema,
  title: z.string(),
  body: z.string(),
  published_at: isoUtcTimestampSchema,
});
export type PublicAnnouncement = z.infer<typeof publicAnnouncementSchema>;

// The public sales state shared by API-PUB-005 and API-PUB-GDS-003 (AVAILABLE <=> a null reason).
const availabilitySchema = z.enum(["AVAILABLE", "UNAVAILABLE"]);
const unavailableReasonSchema = z
  .enum(["SALES_NOT_STARTED", "SALES_CLOSED", "SALES_STOPPED", "SOLD_OUT"])
  .nullable();
const consistentAvailability = (item: {
  availability: "AVAILABLE" | "UNAVAILABLE";
  unavailable_reason: string | null;
}) => (item.availability === "AVAILABLE") === (item.unavailable_reason === null);

/** API-PUB-005. `availability` and `unavailable_reason` go together (AVAILABLE <=> null). */
export const publicEntryOfferingListSchema = z.strictObject({
  items: z.array(
    z
      .strictObject({
        offering_ref: lowerCaseUuidSchema,
        name: z.string(),
        description: z.string().nullable(),
        unit_price: moneySchema,
        sales_starts_at: isoUtcTimestampSchema,
        sales_ends_at: isoUtcTimestampSchema,
        purchase_limit: int32,
        availability: availabilitySchema,
        unavailable_reason: unavailableReasonSchema,
      })
      .refine(consistentAvailability),
  ),
});
export type PublicEntryOfferingList = z.infer<typeof publicEntryOfferingListSchema>;

/**
 * API-PUB-GDS-002: one Goods, the same shape in the list (API-PUB-010) and the detail (API-PUB-011).
 * No Inventory counter, remaining quantity or `sale_control_state` is declared. `purchase_limit` has a
 * database CHECK `> 0`.
 */
export const publicGoodsSchema = z
  .strictObject({
    goods_ref: lowerCaseUuidSchema,
    name: z.string(),
    description: z.string().nullable(),
    unit_price: moneySchema,
    sales_starts_at: isoUtcTimestampSchema,
    sales_ends_at: isoUtcTimestampSchema,
    purchase_limit: z.number().int().min(1).max(INT32_MAX),
    availability: availabilitySchema,
    unavailable_reason: unavailableReasonSchema,
  })
  .refine(consistentAvailability);
export type PublicGoods = z.infer<typeof publicGoodsSchema>;

/** API-PUB-010. */
export const publicGoodsListSchema = z.strictObject({ items: z.array(publicGoodsSchema) });
export type PublicGoodsList = z.infer<typeof publicGoodsListSchema>;

/** API-PUB-012. */
export const publicSponsorLogoListSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      logo_ref: lowerCaseUuidSchema,
      display_name: z.string().min(1),
      image_url: httpsUrlSchema,
      link_url: httpsUrlSchema.nullable(),
      sort_order: z.number().int().min(0).max(INT32_MAX),
    }),
  ),
});
export type PublicSponsorLogoList = z.infer<typeof publicSponsorLogoListSchema>;

// ---- SPEC-110 §26.3 (UCR-110-029) Karaoke public read: API-PUB-006..009 ------------------------------------
// The sales guide, the hour buckets, the Slots and the Slot detail. No Slot `state`, `cycle_end`, Exclusive
// Scope, counter, `sale_control_state`, configuration ref, previous / next date, timestamp or Internal ID is
// declared (API-PUB-KRK-006), so none can be added without changing the schema.

const karaokeSalesReasonSchema = z
  .enum(["SALES_NOT_STARTED", "SALES_CLOSED", "SALES_STOPPED"])
  .nullable();
const karaokeSlotReasonSchema = z
  .enum([
    "HELD",
    "SOLD",
    "SALES_STOPPED",
    "SALES_NOT_STARTED",
    "SALES_CLOSED",
    "PAYMENT_WINDOW_TOO_SHORT",
  ])
  .nullable();
// The two standard minutes are fixed by the database (CHECK = 15 and = 5). Declared as a number refined to the
// value, not as a literal type, so a producer (and the test fixtures) may type the field as a plain number.
const exactlyNumber = (value: number) => z.number().refine((candidate) => candidate === value);
const purchaseLimitSchema = z.number().int().min(1).max(INT32_MAX);

/** API-PUB-006. `sale_dates`: the distinct business dates of every Slot, ascending (API-PUB-KRK-002). */
export const publicKaraokeSalesSchema = z
  .strictObject({
    name: z.string(),
    unit_price: moneySchema,
    sales_starts_at: isoUtcTimestampSchema,
    sales_ends_at: isoUtcTimestampSchema,
    purchase_limit: purchaseLimitSchema,
    standard_usage_minutes: exactlyNumber(15),
    standard_maintenance_minutes: exactlyNumber(5),
    availability: availabilitySchema,
    unavailable_reason: karaokeSalesReasonSchema,
    sale_dates: z
      .array(publicBusinessDateParamSchema)
      .refine((dates) =>
        dates.every((date, index) => index === 0 || (dates[index - 1] ?? "") < date),
      ),
  })
  .refine(consistentAvailability);
export type PublicKaraokeSales = z.infer<typeof publicKaraokeSalesSchema>;

/** API-PUB-007: only hours that have a Slot, ascending; `available_count <= total_count` (KRK-AVL-004). */
export const publicKaraokeBucketListSchema = z.strictObject({
  items: z
    .array(
      z
        .strictObject({
          hour: z.number().int().min(0).max(23),
          total_count: z.number().int().min(1).max(INT32_MAX),
          available_count: z.number().int().min(0).max(INT32_MAX),
        })
        .refine((bucket) => bucket.available_count <= bucket.total_count),
    )
    .refine((items) =>
      items.every((item, index) => index === 0 || (items[index - 1]?.hour ?? 99) < item.hour),
    ),
});
export type PublicKaraokeBucketList = z.infer<typeof publicKaraokeBucketListSchema>;

/** SPEC-110 §27 (API-PUB-008): one Slot. */
export const publicKaraokeSlotSchema = z
  .strictObject({
    slot_ref: lowerCaseUuidSchema,
    usage_start: isoUtcTimestampSchema,
    usage_end: isoUtcTimestampSchema,
    availability: availabilitySchema,
    unavailable_reason: karaokeSlotReasonSchema,
  })
  .refine(consistentAvailability);
export type PublicKaraokeSlot = z.infer<typeof publicKaraokeSlotSchema>;

/** API-PUB-008. */
export const publicKaraokeSlotListSchema = z.strictObject({
  items: z.array(publicKaraokeSlotSchema),
});
export type PublicKaraokeSlotList = z.infer<typeof publicKaraokeSlotListSchema>;

/** API-PUB-009: the §27 Slot plus the configuration's `unit_price` and `purchase_limit`. */
export const publicKaraokeSlotDetailSchema = z
  .strictObject({
    slot_ref: lowerCaseUuidSchema,
    usage_start: isoUtcTimestampSchema,
    usage_end: isoUtcTimestampSchema,
    availability: availabilitySchema,
    unavailable_reason: karaokeSlotReasonSchema,
    unit_price: moneySchema,
    purchase_limit: purchaseLimitSchema,
  })
  .refine(consistentAvailability);
export type PublicKaraokeSlotDetail = z.infer<typeof publicKaraokeSlotDetailSchema>;
