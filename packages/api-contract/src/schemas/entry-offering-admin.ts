import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema, moneySchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

// SPEC-110 §48.1 API-ADM-ENT-SALES-001 / 002 / 003 (UCR-110-028), §48.3.11, §10 isoUtc, §11 Money. Every object is strict and every
// response key is always present (nullable columns are `.nullable()`, never optional).

const INT4_MAX = 2_147_483_647;
const SALE_AMOUNT_MAX = 99_999_999;

/** SPEC-110 §48.3.11 `entryOfferingListQuery`: the allowlist exactly. Sort is fixed (`created_at DESC, public_ref DESC`). */
export const entryOfferingListQuerySchema = listQuerySchema({
  sale_control_state: z.enum(["ENABLED", "SUSPENDED"]).optional(),
});

/** Path `offering_ref` (SPEC-110 §9 `publicRefInput`: a UUID of any case, lower-cased). */
export const entryOfferingRefParamSchema = publicRefParamSchema;

const saleControlStateSchema = z.enum(["ENABLED", "SUSPENDED"]);
const counterSchema = z.number().int().min(0).max(INT4_MAX);
const purchaseLimitSchema = z.number().int().min(1).max(INT4_MAX);

/** An instant of a request: §10 isoUtc, years 0001..9999 (PostgreSQL has no year 0 in this notation). */
const requestInstantSchema = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));

// SPEC-030 BR-SAL-010 (trim, then well-formed, no Cc, 1..200 code points). The rule is @off-r39x/domain `normalizeSaleName`; by
// convention this package does not import the domain package, so the same checks are copied here. That this copy agrees with
// `normalizeSaleName` is confirmed by a unit test (added by the tester), not by the code itself.
const LONE_SURROGATE = /\p{Cs}/u;
const CONTROL = /\p{Cc}/u;
const isSaleName = (value: string): boolean => {
  const length = [...value].length;
  return length >= 1 && length <= 200 && !LONE_SURROGATE.test(value) && !CONTROL.test(value);
};
const saleNameSchema = z
  .string()
  .transform((value) => value.trim())
  .refine(isSaleName);

// `description` is kept as sent (never trimmed); PostgreSQL `text` cannot hold U+0000, and a lone surrogate is not well-formed.
const descriptionSchema = z
  .string()
  .refine((value) => !value.includes("\u0000") && !LONE_SURROGATE.test(value));

/**
 * API-ADM-ENT-SALES-003 body (UCR-110-028): a strict partial update. Only the fields present are changed; `held_quantity`,
 * `committed_quantity`, any ID, the reference, the price object and every server-owned timestamp are refused as unknown keys
 * (SEC-API-012, BR-SAL-008). `name`, `unit_amount`, `currency`, `sales_*`, `sale_control_state`, `sales_capacity` and
 * `purchase_limit` are never null; `description` and the check-in window may be null (null clears the value). A body with no edit
 * field (`expected_updated_at` alone included) is refused. The period is judged here only when both ends are in the body: a body
 * with one end is judged against the locked row in the transaction (422). The instants of a body are millisecond values as sent,
 * so the order stays `<` (SPEC-110 §48.1 Zod); the response schemas below compare with `<=`.
 */
export const entryOfferingUpdateRequestSchema = z
  .strictObject({
    name: saleNameSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    unit_amount: z.number().int().min(0).max(SALE_AMOUNT_MAX).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    sales_starts_at: requestInstantSchema.optional(),
    sales_ends_at: requestInstantSchema.optional(),
    sale_control_state: saleControlStateSchema.optional(),
    sales_capacity: counterSchema.optional(),
    purchase_limit: purchaseLimitSchema.optional(),
    checkin_opens_at: requestInstantSchema.nullable().optional(),
    checkin_closes_at: requestInstantSchema.nullable().optional(),
    expected_updated_at: requestInstantSchema.optional(),
  })
  .refine((body) => Object.keys(body).some((key) => key !== "expected_updated_at"))
  .refine(
    (body) =>
      body.sales_starts_at === undefined ||
      body.sales_ends_at === undefined ||
      body.sales_starts_at < body.sales_ends_at,
  )
  .refine(
    (body) =>
      body.checkin_opens_at === undefined ||
      body.checkin_opens_at === null ||
      body.checkin_closes_at === undefined ||
      body.checkin_closes_at === null ||
      body.checkin_opens_at < body.checkin_closes_at,
  );
export type EntryOfferingUpdateRequest = z.infer<typeof entryOfferingUpdateRequestSchema>;

// A row the database CHECKs would refuse is a producer defect (DEV-API-003): the response schema refuses it too. The instants are
// compared as answered, truncated to milliseconds (SPEC-110 §10). Truncation keeps the order, so a row that satisfies the CHECK
// (start < end in microseconds) has start <= end here: a period inside one millisecond has two equal ends and is answered (user
// decision J-10, plan v1.13). A reversal cannot come from such a row and is refused.
const consistent = (item: {
  held_quantity: number;
  committed_quantity: number;
  sales_capacity: number;
  sales_starts_at: string;
  sales_ends_at: string;
}) =>
  item.held_quantity + item.committed_quantity <= item.sales_capacity &&
  item.sales_starts_at <= item.sales_ends_at;

/** API-ADM-ENT-SALES-001 item: ten keys (UCR-110-028). */
export const entryOfferingListItemSchema = z
  .strictObject({
    offering_ref: lowerCaseUuidSchema,
    name: z.string(),
    unit_price: moneySchema,
    sales_starts_at: isoUtcTimestampSchema,
    sales_ends_at: isoUtcTimestampSchema,
    sale_control_state: saleControlStateSchema,
    sales_capacity: counterSchema,
    held_quantity: counterSchema,
    committed_quantity: counterSchema,
    purchase_limit: purchaseLimitSchema,
  })
  .refine(consistent);
export type EntryOfferingListItem = z.infer<typeof entryOfferingListItemSchema>;

/** SPEC-110 §12 list envelope of API-ADM-ENT-SALES-001. */
export const entryOfferingListResponseSchema = listDataSchema(entryOfferingListItemSchema);
export type EntryOfferingList = z.infer<typeof entryOfferingListResponseSchema>;

/** API-ADM-ENT-SALES-002 data and the 200 of API-ADM-ENT-SALES-003: fourteen keys, no Internal ID. */
export const entryOfferingDetailSchema = z
  .strictObject({
    offering_ref: lowerCaseUuidSchema,
    name: z.string(),
    description: z.string().nullable(),
    unit_price: moneySchema,
    sales_starts_at: isoUtcTimestampSchema,
    sales_ends_at: isoUtcTimestampSchema,
    sale_control_state: saleControlStateSchema,
    sales_capacity: counterSchema,
    held_quantity: counterSchema,
    committed_quantity: counterSchema,
    purchase_limit: purchaseLimitSchema,
    checkin_opens_at: isoUtcTimestampSchema.nullable(),
    checkin_closes_at: isoUtcTimestampSchema.nullable(),
    updated_at: isoUtcTimestampSchema,
  })
  .refine(consistent)
  // Same rule for the check-in window: a window inside one millisecond is answered with two equal ends, only a reversal is
  // refused.
  .refine(
    (item) =>
      item.checkin_opens_at === null ||
      item.checkin_closes_at === null ||
      item.checkin_opens_at <= item.checkin_closes_at,
  );
export type EntryOfferingDetail = z.infer<typeof entryOfferingDetailSchema>;
