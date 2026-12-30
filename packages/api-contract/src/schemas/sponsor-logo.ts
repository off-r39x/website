import { z } from "zod";
import { expectedUpdatedAtSchema } from "./admin-content-common.ts";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { isSponsorLogoUrl, publicRefParamSchema } from "./public.ts";

/** SPEC-110 §47.1, §48.3.13 `sponsorLogoListQuery` (API-ADM-CNT-017, API-ADM-READ-003): `state`, `limit` and `cursor` only. Sort is fixed (`sort_order ASC, public_ref ASC`). */
export const sponsorLogoListQuerySchema = listQuerySchema({
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
});

/** SPEC-110 §47.1 path parameter `logo_ref` (`publicRefInput`, lower-cased). */
export const sponsorLogoRefParamSchema = publicRefParamSchema;

// SEC-WEB-026 form only (API-ADM-READ-004 1): a stored value the public read would refuse is a producer defect (500). The length,
// the allowed origin and the spaces around the URL (the write rule trims them, String.prototype.trim) are not judged here, and the
// value is returned as stored, so that the Administrator can see it and correct it by PATCH. A control character is judged
// anywhere, the ends included (a tab or a line break is not a space to forgive).
const CONTROL_CHARACTER = /\p{Cc}/u;
const storedUrlSchema = z
  .string()
  .refine((value) => !CONTROL_CHARACTER.test(value) && isSponsorLogoUrl(value.trim()));

// SPEC-110 §41 API-ADM-READ-004 1: a time is of years 0001-9999. isoUtcTimestampSchema alone also takes year 0000, which the
// request side keeps (`expected_updated_at` of year 0000 is a 409, not a 400), so the response refuses it here.
const storedTimestampSchema = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));

/**
 * SPEC-110 §47.1 Sponsor Logo detail (API-ADM-CNT-017 / 018, and the answer of 019 to 021): nine keys, all required, strict. No Internal ID and no Event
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
    published_at: storedTimestampSchema.nullable(),
    created_at: storedTimestampSchema,
    updated_at: storedTimestampSchema,
  })
  .refine((detail) => detail.state !== "PUBLISHED" || detail.published_at !== null);
export type AdminSponsorLogoDetail = z.infer<typeof adminSponsorLogoDetailSchema>;

// SPEC-110 §47.1 "Input" (the write bodies): a string is trimmed (String.prototype.trim), then judged; the trimmed value is the
// output, which is what is stored and digested. A value that fails is refused as sent: nothing is cut, replaced, removed or
// normalised, and a blank link_url is not null.
const LONE_SURROGATE = /\p{Cs}/u;
const trimmedSchema = (maxCodePoints: number, accepts: (value: string) => boolean) =>
  z
    .string()
    .transform((value) => value.trim())
    .pipe(
      z
        .string()
        .refine((value) => !LONE_SURROGATE.test(value))
        .refine((value) => value.length > 0 && [...value].length <= maxCodePoints)
        .refine(accepts),
    );
const displayNameSchema = trimmedSchema(200, (value) => !CONTROL_CHARACTER.test(value));
const requestUrlSchema = trimmedSchema(2048, isSponsorLogoUrl);
const sortOrderSchema = z.number().int().min(0).max(2147483647);

/** SPEC-110 §47.1 body of API-ADM-CNT-019. An omitted field gets no default here (the request digest is of the body as sent). */
export const sponsorLogoCreateRequestSchema = z.strictObject({
  display_name: displayNameSchema,
  image_url: requestUrlSchema,
  link_url: requestUrlSchema.nullable().optional(),
  sort_order: sortOrderSchema.optional(),
});
export type SponsorLogoCreateRequest = z.infer<typeof sponsorLogoCreateRequestSchema>;

/** SPEC-110 §47.1 body of API-ADM-CNT-020: one or more edit fields and `expected_updated_at`; only `link_url` may be null. */
export const sponsorLogoUpdateRequestSchema = z
  .strictObject({
    display_name: displayNameSchema.optional(),
    image_url: requestUrlSchema.optional(),
    link_url: requestUrlSchema.nullable().optional(),
    sort_order: sortOrderSchema.optional(),
    expected_updated_at: expectedUpdatedAtSchema,
  })
  .refine(
    (body) =>
      body.display_name !== undefined ||
      body.image_url !== undefined ||
      body.link_url !== undefined ||
      body.sort_order !== undefined,
  );
export type SponsorLogoUpdateRequest = z.infer<typeof sponsorLogoUpdateRequestSchema>;

/** SPEC-110 §47.1 body of API-ADM-CNT-021. The actions are those of @off-r39x/domain (this package does not import it). */
export const sponsorLogoPublicationRequestSchema = z.strictObject({
  action: z.enum(["PUBLISH", "UNPUBLISH", "ARCHIVE", "RESTORE_DRAFT"]),
  expected_updated_at: expectedUpdatedAtSchema,
});
export type SponsorLogoPublicationRequest = z.infer<typeof sponsorLogoPublicationRequestSchema>;

/** SPEC-110 §12 list envelope of API-ADM-CNT-017. */
export const adminSponsorLogoListResponseSchema = listDataSchema(adminSponsorLogoDetailSchema);
export type AdminSponsorLogoListResponse = z.infer<typeof adminSponsorLogoListResponseSchema>;
