import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

/** SPEC-110 §47.1, §48.3.13 `sponsorLogoListQuery` (API-ADM-CNT-017, API-ADM-READ-003): `state`, `limit` and `cursor` only. Sort is fixed (`sort_order ASC, public_ref ASC`). */
export const sponsorLogoListQuerySchema = listQuerySchema({
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
});

/** SPEC-110 §47.1 path parameter `logo_ref` (`publicRefInput`, lower-cased). */
export const sponsorLogoRefParamSchema = publicRefParamSchema;

// 1 to 2048 Unicode code points, as the table's `char_length` CHECK counts them. Not judged as a URL: the administrator reaches a
// row the public read refuses (an old http image) and must be able to see it to correct it (plan G-d-11).
const storedUrlSchema = z.string().refine((value) => {
  const length = Array.from(value).length;
  return length >= 1 && length <= 2048;
});

/**
 * SPEC-110 §47.1 Sponsor Logo detail (API-ADM-CNT-017 / 018): nine keys, all required, strict. No Internal ID and no Event
 * (SPEC-110 §8, §55). `link_url` and `published_at` are nullable, never optional.
 */
export const sponsorLogoDetailSchema = z.strictObject({
  logo_ref: lowerCaseUuidSchema,
  display_name: z.string(),
  image_url: storedUrlSchema,
  link_url: storedUrlSchema.nullable(),
  sort_order: z.number().int().min(0).max(2147483647),
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]),
  published_at: isoUtcTimestampSchema.nullable(),
  created_at: isoUtcTimestampSchema,
  updated_at: isoUtcTimestampSchema,
});
export type SponsorLogoDetail = z.infer<typeof sponsorLogoDetailSchema>;

/** SPEC-110 §12 list envelope of API-ADM-CNT-017. */
export const sponsorLogoListResponseSchema = listDataSchema(sponsorLogoDetailSchema);
export type SponsorLogoList = z.infer<typeof sponsorLogoListResponseSchema>;
