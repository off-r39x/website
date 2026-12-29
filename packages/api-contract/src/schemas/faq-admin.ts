import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

const faqState = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);

/** SPEC-110 §48.3.9 `faqListQuery` (API-ADM-CNT-003). The sort is fixed (`sort_order ASC, public_ref ASC`). */
export const faqListQuerySchema = listQuerySchema({ state: faqState.optional() });

/** API-ADM-CNT-004 path parameter `faq_ref` (SPEC-110 §9 `publicRefInput`, lower-cased). */
export const faqRefParamSchema = publicRefParamSchema;

// SPEC-110 §41 API-ADM-READ-004 item 1: a response instant is one of the years 0001-9999. The shared `isoUtcTimestampSchema`
// accepts year 0000 and stays so, because the request side (`expected_updated_at`) answers year 0000 with 409; only the response
// instants refuse it here (the L2-5 common decision of 2026-12-29: each admin content schema keeps such a file-local constant).
const storedTimestampSchema = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));

// The response schemas are also the check of the stored values (API-ADM-READ-004 item 1): shape and invariants only. The
// length, control characters and surrounding white space of `question` / `answer` are rules of writing (§46.1 item 7), so the
// stored text is returned as it is. Nothing is trimmed, defaulted or transformed.
const faqItemShape = {
  faq_ref: lowerCaseUuidSchema,
  question: z.string(),
  state: faqState,
  sort_order: z.number().int().min(0).max(2147483647),
  published_at: storedTimestampSchema.nullable(),
  updated_at: storedTimestampSchema,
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
