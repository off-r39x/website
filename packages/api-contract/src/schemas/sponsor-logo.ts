import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { isSponsorLogoUrl, publicRefParamSchema } from "./public.ts";

/** SPEC-110 §47.1, §48.3.13 `sponsorLogoListQuery` (API-ADM-CNT-017, API-ADM-READ-003): `state`, `limit` and `cursor` only. Sort is fixed (`sort_order ASC, public_ref ASC`). */
export const sponsorLogoListQuerySchema = listQuerySchema({
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
});

/** SPEC-110 §47.1 path parameter `logo_ref` (`publicRefInput`, lower-cased). */
export const sponsorLogoRefParamSchema = publicRefParamSchema;

// SEC-WEB-026 form only (API-ADM-READ-004): a stored value the public read would refuse is a producer defect (500). The length
// and the allowed origin are not judged here.
const storedUrlSchema = z.string().refine(isSponsorLogoUrl);

/**
 * SPEC-110 §47.1 Sponsor Logo detail (API-ADM-CNT-017 / 018): nine keys, all required, strict. No Internal ID and no Event
 * (SPEC-110 §8, §55). `link_url` and `published_at` are nullable, never optional. A PUBLISHED Logo has `published_at`.
 */
export const adminSponsorLogoDetailSchema = z
  .strictObject({
    logo_ref: lowerCaseUuidSchema,
    display_name: z.string(),
    image_url: storedUrlSchema,
    link_url: storedUrlSchema.nullable(),
    sort_order: z.number().int().min(0).max(2147483647),
    state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]),
    published_at: isoUtcTimestampSchema.nullable(),
    created_at: isoUtcTimestampSchema,
    updated_at: isoUtcTimestampSchema,
  })
  .refine((detail) => detail.state !== "PUBLISHED" || detail.published_at !== null);
export type AdminSponsorLogoDetail = z.infer<typeof adminSponsorLogoDetailSchema>;

/** SPEC-110 §12 list envelope of API-ADM-CNT-017. */
export const adminSponsorLogoListResponseSchema = listDataSchema(adminSponsorLogoDetailSchema);
export type AdminSponsorLogoListResponse = z.infer<typeof adminSponsorLogoListResponseSchema>;
