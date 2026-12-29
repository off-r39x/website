import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type emptyPublicQuerySchema,
  type PublicAnnouncement,
  type PublicAnnouncementList,
  type PublicEntryOfferingList,
  type PublicEvent,
  type PublicFaqList,
  type PublicGoods,
  type PublicGoodsList,
  type PublicKaraokeBucketList,
  type PublicKaraokeSales,
  type PublicKaraokeSlotDetail,
  type PublicKaraokeSlotList,
  type PublicSponsorLogoList,
  publicAnnouncementListSchema,
  publicAnnouncementSchema,
  publicEntryOfferingListSchema,
  publicEventSchema,
  publicFaqListSchema,
  publicGoodsListSchema,
  publicGoodsSchema,
  publicKaraokeBucketListSchema,
  publicKaraokeSalesSchema,
  publicKaraokeSlotDetailSchema,
  publicKaraokeSlotListSchema,
  publicSponsorLogoListSchema,
} from "./schemas/public.ts";

// Hono Input type of the (empty) Query: validated by the injected `query` middleware, which stores the
// value outside Hono's validated data (as validateJson does), so only `in` is declared. The Query is
// optional for hc<AppType>: a client sends none (the only valid Query is empty).
type PublicQueryInput = { in: { query?: z.input<typeof emptyPublicQuerySchema> } };

const EVENT = "/api/v1/public/event";
const FAQS = "/api/v1/public/faqs";
const ANNOUNCEMENTS = "/api/v1/public/announcements";
const ANNOUNCEMENT = "/api/v1/public/announcements/:announcement_ref";
const ENTRY_OFFERINGS = "/api/v1/public/entry-offerings";
const SPONSOR_LOGOS = "/api/v1/public/sponsor-logos";
const GOODS = "/api/v1/public/goods";
const GOODS_DETAIL = "/api/v1/public/goods/:goods_ref";
const KARAOKE_SALES = "/api/v1/public/karaoke/sales";
const KARAOKE_BUCKETS = "/api/v1/public/karaoke/days/:date/buckets";
const KARAOKE_SLOTS = "/api/v1/public/karaoke/days/:date/slots";
const KARAOKE_SLOT_DETAIL = "/api/v1/public/karaoke/slots/:slot_ref";

/**
 * SPEC-110 §26 / §26.1 / §26.2 / §26.3: the public read Operations API-PUB-001..005, API-PUB-012,
 * API-PUB-010..011 (Goods) and API-PUB-006..009 (Karaoke), GET only. Every
 * route runs `guard` (fail closed when the store is absent), then `query` (the empty strict Query), then
 * the handler, whose data is checked against the route's strict response schema (DEV-API-002/003).
 * No authentication is part of this namespace (SPEC-110 §6). The server mounts this same builder.
 */
export function createPublicReadRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  guard: MiddlewareHandler<E>;
  query: MiddlewareHandler<E, string, PublicQueryInput>;
  /** API-PUB-001. */
  event: { load: (c: Context<E>) => Promise<PublicEvent> };
  /** API-PUB-002. */
  faqs: { load: (c: Context<E>) => Promise<PublicFaqList> };
  /** API-PUB-003. */
  announcements: { load: (c: Context<E>) => Promise<PublicAnnouncementList> };
  /** API-PUB-004. The path parameter is validated by the loader's route (announcementRefParamSchema). */
  announcement: {
    load: (c: Context<E, typeof ANNOUNCEMENT, PublicQueryInput>) => Promise<PublicAnnouncement>;
  };
  /** API-PUB-005. */
  entryOfferings: { load: (c: Context<E>) => Promise<PublicEntryOfferingList> };
  /** API-PUB-012. */
  sponsorLogos: { load: (c: Context<E>) => Promise<PublicSponsorLogoList> };
  /** API-PUB-010 (SPEC-110 §26.2). */
  goods: { load: (c: Context<E>) => Promise<PublicGoodsList> };
  /** API-PUB-011. The path parameter is validated by the loader's route (goodsRefParamSchema). */
  goodsDetail: {
    load: (c: Context<E, typeof GOODS_DETAIL, PublicQueryInput>) => Promise<PublicGoods>;
  };
  /** API-PUB-006 (SPEC-110 §26.3). */
  karaokeSales: { load: (c: Context<E>) => Promise<PublicKaraokeSales> };
  /** API-PUB-007. The path parameter `date` is validated by the loader (publicBusinessDateParamSchema). */
  karaokeBuckets: {
    load: (
      c: Context<E, typeof KARAOKE_BUCKETS, PublicQueryInput>,
    ) => Promise<PublicKaraokeBucketList>;
  };
  /** API-PUB-008. The path parameter `date` is validated by the loader (publicBusinessDateParamSchema). */
  karaokeSlots: {
    load: (c: Context<E, typeof KARAOKE_SLOTS, PublicQueryInput>) => Promise<PublicKaraokeSlotList>;
  };
  /** API-PUB-009. The path parameter is validated by the loader (slotRefParamSchema). */
  karaokeSlotDetail: {
    load: (
      c: Context<E, typeof KARAOKE_SLOT_DETAIL, PublicQueryInput>,
    ) => Promise<PublicKaraokeSlotDetail>;
  };
}) {
  const { guard, query, requestId } = dependencies;
  return new Hono<E>()
    .get(EVENT, guard, query, async (c: Context<E, typeof EVENT, PublicQueryInput>) =>
      c.json(envelope(publicEventSchema, await dependencies.event.load(c), requestId(c))),
    )
    .get(FAQS, guard, query, async (c: Context<E, typeof FAQS, PublicQueryInput>) =>
      c.json(envelope(publicFaqListSchema, await dependencies.faqs.load(c), requestId(c))),
    )
    .get(
      ANNOUNCEMENTS,
      guard,
      query,
      async (c: Context<E, typeof ANNOUNCEMENTS, PublicQueryInput>) =>
        c.json(
          envelope(
            publicAnnouncementListSchema,
            await dependencies.announcements.load(c),
            requestId(c),
          ),
        ),
    )
    .get(ANNOUNCEMENT, guard, query, async (c: Context<E, typeof ANNOUNCEMENT, PublicQueryInput>) =>
      c.json(
        envelope(publicAnnouncementSchema, await dependencies.announcement.load(c), requestId(c)),
      ),
    )
    .get(
      ENTRY_OFFERINGS,
      guard,
      query,
      async (c: Context<E, typeof ENTRY_OFFERINGS, PublicQueryInput>) =>
        c.json(
          envelope(
            publicEntryOfferingListSchema,
            await dependencies.entryOfferings.load(c),
            requestId(c),
          ),
        ),
    )
    .get(
      SPONSOR_LOGOS,
      guard,
      query,
      async (c: Context<E, typeof SPONSOR_LOGOS, PublicQueryInput>) =>
        c.json(
          envelope(
            publicSponsorLogoListSchema,
            await dependencies.sponsorLogos.load(c),
            requestId(c),
          ),
        ),
    )
    .get(GOODS, guard, query, async (c: Context<E, typeof GOODS, PublicQueryInput>) =>
      c.json(envelope(publicGoodsListSchema, await dependencies.goods.load(c), requestId(c))),
    )
    .get(GOODS_DETAIL, guard, query, async (c: Context<E, typeof GOODS_DETAIL, PublicQueryInput>) =>
      c.json(envelope(publicGoodsSchema, await dependencies.goodsDetail.load(c), requestId(c))),
    )
    .get(
      KARAOKE_SALES,
      guard,
      query,
      async (c: Context<E, typeof KARAOKE_SALES, PublicQueryInput>) =>
        c.json(
          envelope(publicKaraokeSalesSchema, await dependencies.karaokeSales.load(c), requestId(c)),
        ),
    )
    .get(
      KARAOKE_BUCKETS,
      guard,
      query,
      async (c: Context<E, typeof KARAOKE_BUCKETS, PublicQueryInput>) =>
        c.json(
          envelope(
            publicKaraokeBucketListSchema,
            await dependencies.karaokeBuckets.load(c),
            requestId(c),
          ),
        ),
    )
    .get(
      KARAOKE_SLOTS,
      guard,
      query,
      async (c: Context<E, typeof KARAOKE_SLOTS, PublicQueryInput>) =>
        c.json(
          envelope(
            publicKaraokeSlotListSchema,
            await dependencies.karaokeSlots.load(c),
            requestId(c),
          ),
        ),
    )
    .get(
      KARAOKE_SLOT_DETAIL,
      guard,
      query,
      async (c: Context<E, typeof KARAOKE_SLOT_DETAIL, PublicQueryInput>) =>
        c.json(
          envelope(
            publicKaraokeSlotDetailSchema,
            await dependencies.karaokeSlotDetail.load(c),
            requestId(c),
          ),
        ),
    );
}
