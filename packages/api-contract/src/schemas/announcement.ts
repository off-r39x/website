import { z } from "zod";
import { expectedUpdatedAtSchema, publicContentTextSchema } from "./admin-content-common.ts";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";

const announcementStateSchema = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);

/** SPEC-110 §48.3.10 (API-ADM-CNT-009): `state`, `limit` and `cursor` only. The sort is fixed. */
export const adminAnnouncementListQuerySchema = listQuerySchema({
  state: announcementStateSchema.optional(),
});

// SPEC-110 §41 API-ADM-READ-004: the response schema checks shape and invariants only. The title and the body are the stored
// values: their length, control characters and surrounding spaces are write rules (400), and nothing here transforms them.
// A time is of years 0001-9999 (item 1): isoUtcTimestampSchema alone also takes year 0000, which the request side keeps
// (`expected_updated_at` of year 0000 is a 409, not a 400), so the response refuses it here.
const storedTimestampSchema = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));
const summaryShape = {
  announcement_ref: lowerCaseUuidSchema,
  title: z.string(),
  state: announcementStateSchema,
  published_at: storedTimestampSchema.nullable(),
  updated_at: storedTimestampSchema,
};
const publishedHasDate = (value: { state: string; published_at: string | null }) =>
  value.state !== "PUBLISHED" || value.published_at !== null;

/** SPEC-110 §46 API-ADM-CNT-009 item: five keys. */
export const adminAnnouncementListItemSchema = z
  .strictObject(summaryShape)
  .refine(publishedHasDate);
export type AdminAnnouncementListItem = z.infer<typeof adminAnnouncementListItemSchema>;

/** SPEC-110 §46 API-ADM-CNT-010 detail: six keys. */
export const adminAnnouncementDetailSchema = z
  .strictObject({ ...summaryShape, body: z.string() })
  .refine(publishedHasDate);
export type AdminAnnouncementDetail = z.infer<typeof adminAnnouncementDetailSchema>;

/** SPEC-110 §12 list envelope of API-ADM-CNT-009. */
export const adminAnnouncementListResponseSchema = listDataSchema(adminAnnouncementListItemSchema);
export type AdminAnnouncementList = z.infer<typeof adminAnnouncementListResponseSchema>;

// SPEC-110 §46.1 items 2, 7 and 8: the write rules. Both bodies are strict: state, published_at, the Event, the references and
// the times are the server's (SEC-API-012).
const titleSchema = publicContentTextSchema({ maxCodePoints: 200, allowLineFeed: false });
const bodySchema = publicContentTextSchema({ maxCodePoints: 10000, allowLineFeed: true });

/** API-ADM-CNT-011. */
export const adminAnnouncementCreateRequestSchema = z.strictObject({
  title: titleSchema,
  body: bodySchema,
});
export type AdminAnnouncementCreateRequest = z.infer<typeof adminAnnouncementCreateRequestSchema>;

/** API-ADM-CNT-012: at least one of the two edit fields, and `expected_updated_at`. */
export const adminAnnouncementUpdateRequestSchema = z
  .strictObject({
    title: titleSchema.optional(),
    body: bodySchema.optional(),
    expected_updated_at: expectedUpdatedAtSchema,
  })
  .refine((value) => value.title !== undefined || value.body !== undefined);
export type AdminAnnouncementUpdateRequest = z.infer<typeof adminAnnouncementUpdateRequestSchema>;
