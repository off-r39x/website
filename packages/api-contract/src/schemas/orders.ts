import { z } from "zod";
import { lowerCaseUuidSchema } from "./common.ts";
import { purchaseReasons } from "./errors.ts";
import { publicRefParamSchema } from "./public.ts";

// SPEC-110 §28 API-PUR-ELG-001: the own purchase eligibility read. Every object is strict; the owner is
// never in the body (§53, §54), and the response carries no counter or internal ID (§55).
const kindSchema = z.enum(["ENTRY", "GOODS", "KARAOKE"]);
const INT32_MAX = 2147483647;

const requestItemSchema = z
  .strictObject({
    kind: kindSchema,
    target_ref: publicRefParamSchema,
    requested_quantity: z.number().int().min(1).max(INT32_MAX),
  })
  .refine((item) => item.kind !== "KARAOKE" || item.requested_quantity === 1);

/** Duplicates are judged on (kind, lower-cased target_ref): the ref schema has already lower-cased it. */
export const purchaseEligibilityRequestSchema = z.strictObject({
  items: z
    .array(requestItemSchema)
    .min(1)
    .max(50)
    .refine(
      (items) =>
        new Set(items.map((item) => `${item.kind}:${item.target_ref}`)).size === items.length,
    ),
});
export type PurchaseEligibilityRequest = z.infer<typeof purchaseEligibilityRequestSchema>;

const reasonsSchema = z
  .array(z.enum(purchaseReasons))
  .refine((reasons) =>
    reasons.every(
      (reason, i) =>
        i === 0 ||
        purchaseReasons.indexOf(reason) > purchaseReasons.indexOf(reasons[i - 1] ?? reason),
    ),
  );

/** SPEC-110 API-PUR-ELG-001 Reasons: an item with one of these cannot be bought now, so its maximum is 0. */
const ZERO_MAX_REASONS: ReadonlySet<string> = new Set([
  "NOT_PUBLIC_OR_NOT_FOUND",
  "SALES_NOT_STARTED",
  "SALES_CLOSED",
  "SALES_STOPPED",
  "SOLD_OUT",
  "SLOT_UNAVAILABLE",
  "PAYMENT_WINDOW_TOO_SHORT",
]);

const responseItemSchema = z
  .strictObject({
    kind: kindSchema,
    target_ref: lowerCaseUuidSchema,
    purchasable: z.boolean(),
    reasons: reasonsSchema,
    max_purchasable_quantity: z.number().int().min(0).max(INT32_MAX),
  })
  .refine((item) => item.purchasable === (item.reasons.length === 0))
  // A requested quantity is at least 1 and within the maximum when purchasable (SPEC-110 API-PUR-ELG-001).
  .refine((item) => !item.purchasable || item.max_purchasable_quantity >= 1)
  .refine((item) => !item.reasons.includes("NOT_PUBLIC_OR_NOT_FOUND") || item.reasons.length === 1)
  .refine((item) => item.kind !== "KARAOKE" || item.max_purchasable_quantity <= 1)
  .refine(
    (item) =>
      item.max_purchasable_quantity === 0 ||
      !item.reasons.some((reason) => ZERO_MAX_REASONS.has(reason)),
  );

export const purchaseEligibilityResponseSchema = z.strictObject({
  items: z.array(responseItemSchema).min(1).max(50),
});
export type PurchaseEligibilityList = z.infer<typeof purchaseEligibilityResponseSchema>;
