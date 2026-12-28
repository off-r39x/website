import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

const faqState = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);

/** SPEC-110 §48.3.9 `faqListQuery` (API-ADM-CNT-003). The sort is fixed (`sort_order ASC, public_ref ASC`). */
export const faqListQuerySchema = listQuerySchema({ state: faqState.optional() });

/** API-ADM-CNT-004 path parameter `faq_ref` (SPEC-110 §9 `publicRefInput`, lower-cased). */
export const faqRefParamSchema = publicRefParamSchema;

// SPEC-110 §41 API-ADM-READ-004 item 1: a stored instant is one of the years 0001-9999. `isoUtcTimestampSchema` alone accepts
// year 0000.
const storedInstant = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));

// The response schemas are also the check of the stored values (API-ADM-READ-004 item 1): shape and invariants only. The
// length, control characters and surrounding white space of `question` / `answer` are rules of writing (§46.1 item 7), so the
// stored text is returned as it is. Nothing is trimmed, defaulted or transformed.
const faqItemShape = {
  faq_ref: lowerCaseUuidSchema,
  question: z.string(),
  state: faqState,
  sort_order: z.number().int().min(0).max(2147483647),
  published_at: storedInstant.nullable(),
  updated_at: storedInstant,
};
const publishedHasInstant = (faq: { state: string; published_at: string | null }) =>
  faq.state !== "PUBLISHED" || faq.published_at !== null;

/** API-ADM-CNT-003 list item: six keys; the question summary is `question` in full (§46.1 item 9). */
export const adminFaqListItemSchema = z.strictObject(faqItemShape).refine(publishedHasInstant);
export type AdminFaqListItem = z.infer<typeof adminFaqListItemSchema>;

/** API-ADM-CNT-004 detail. */
export const adminFaqDetailSchema = z
  .strictObject({ ...faqItemShape, answer: z.string() })
  .refine(publishedHasInstant);
export type AdminFaqDetail = z.infer<typeof adminFaqDetailSchema>;

/** SPEC-110 §12 list envelope of API-ADM-CNT-003. */
export const adminFaqListResponseSchema = listDataSchema(adminFaqListItemSchema);
export type AdminFaqList = z.infer<typeof adminFaqListResponseSchema>;
