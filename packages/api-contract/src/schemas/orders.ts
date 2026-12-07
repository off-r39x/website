import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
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

// SPEC-110 API-PUR-ENTRY-001 (Zod): the Entry purchase start. The owner, price, currency, Purpose and payment result are
// never in the body (§53, §54); `quantity` has the same range as API-PUR-CART-001.
export const entryPurchaseRequestSchema = z.strictObject({
  offering_ref: publicRefParamSchema,
  quantity: z.number().int().min(1).max(INT32_MAX),
});
export type EntryPurchaseRequest = z.infer<typeof entryPurchaseRequestSchema>;

// The WHATWG URL parser of the runtime; this package's lib declares no URL global, so only the members read here are
// declared, module-scoped (as in schemas/public.ts).
declare const URL: new (
  input: string,
) => { readonly protocol: string; readonly username: string; readonly password: string };

// SPEC-110 §29 shows the Checkout URL only as an https example, so the rule is the minimum: an https absolute URL that
// parses, no userinfo, no whitespace or control character. A query and a fragment are allowed (a Stripe Checkout URL may
// carry a fragment) and the host is not restricted. Not the Sponsor Logo `httpsUrlSchema`, which refuses both.
const checkoutUrlSchema = z.string().refine((value) => {
  if (/[\s\p{Cc}]/u.test(value)) return false;
  // Checked on the raw string: the URL parser repairs an empty authority ("https:///@host") by dropping the empty
  // userinfo, so the authority right after "https://" must be non-empty and hold no "@" (and no "\", which the parser
  // reads as "/").
  if (!/^https:\/\/[^/?#\\@]+(?:[/?#]|$)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
});

/** §29 Response 200 of the Entry purchase: the Order is AWAITING_PAYMENT; no Session ID, Purpose or internal ID. */
export const entryPurchaseResponseSchema = z.strictObject({
  order_ref: lowerCaseUuidSchema,
  state: z.literal("AWAITING_PAYMENT"),
  checkout: z.strictObject({
    url: checkoutUrlSchema,
    payment_deadline: isoUtcTimestampSchema,
    reused: z.boolean(),
  }),
});
export type EntryPurchaseStart = z.infer<typeof entryPurchaseResponseSchema>;

// SPEC-110 API-PUR-CART-001 (Zod): a Cart of 1 to 50 Entry or Goods Items. Karaoke, the owner, price, currency and Purpose
// are never in the body (§53, §54). Duplicates are judged on (kind, lower-cased ref): the ref schema has lower-cased it.
const cartQuantitySchema = z.number().int().min(1).max(INT32_MAX);
const cartItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("ENTRY"),
    offering_ref: publicRefParamSchema,
    quantity: cartQuantitySchema,
  }),
  z.strictObject({
    kind: z.literal("GOODS"),
    goods_ref: publicRefParamSchema,
    quantity: cartQuantitySchema,
  }),
]);

export const cartPurchaseRequestSchema = z.strictObject({
  items: z
    .array(cartItemSchema)
    .min(1)
    .max(50)
    .refine(
      (items) =>
        new Set(
          items.map(
            (item) => `${item.kind}:${item.kind === "ENTRY" ? item.offering_ref : item.goods_ref}`,
          ),
        ).size === items.length,
    ),
});
export type CartPurchaseRequest = z.infer<typeof cartPurchaseRequestSchema>;

/** §29 Response 200 of the Cart purchase: the Order's Purpose (the three a Cart produces) and its Checkout. */
export const cartPurchaseResponseSchema = z.strictObject({
  order_ref: lowerCaseUuidSchema,
  purpose: z.enum(["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"]),
  state: z.literal("AWAITING_PAYMENT"),
  checkout: entryPurchaseResponseSchema.shape.checkout,
});
export type CartPurchaseStart = z.infer<typeof cartPurchaseResponseSchema>;
