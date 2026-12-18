import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema, moneySchema } from "./common.ts";
import { purchaseReasons } from "./errors.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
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
) => {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly port: string;
  readonly hostname: string;
};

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

// SPEC-110 §29 API-CHK-001: the body is empty (`{}`), and the 200 `data` is the same shape as the purchase start's: the Order is
// AWAITING_PAYMENT and `checkout` is the URL, the Payment Deadline and whether an existing Checkout was re-used.
export const checkoutRequestSchema = z.strictObject({});
export type CheckoutRequest = z.infer<typeof checkoutRequestSchema>;
export const checkoutResponseSchema = entryPurchaseResponseSchema;
export type CheckoutResponse = z.infer<typeof checkoutResponseSchema>;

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

// SPEC-110 §31 API-ORD-003 (UCR-110-019): the owner's Order detail / Purchase Status. A wire rule shared with the Order
// list (API-ORD-001), so the state-to-outcome correspondence lives here, once. The enums are this package's own (it does
// not import the domain package).
export const ORDER_STATES = [
  "PREPARED",
  "AWAITING_PAYMENT",
  "CONFIRMED",
  "PAYMENT_FAILED",
  "CANCELED",
  "EXPIRED",
  "REVIEW_REQUIRED",
] as const;
export type OrderStatus = (typeof ORDER_STATES)[number];
export const ORDER_OUTCOMES = [
  "PENDING",
  "CONFIRMED",
  "TERMINAL_FAILURE",
  "REVIEW_REQUIRED",
] as const;
export type OrderOutcome = (typeof ORDER_OUTCOMES)[number];

/** SPEC-110 §31 (API-ORD-001 `outcome`): the one correspondence from Order State to outcome. */
export const ORDER_OUTCOME_BY_STATE = {
  PREPARED: "PENDING",
  AWAITING_PAYMENT: "PENDING",
  CONFIRMED: "CONFIRMED",
  PAYMENT_FAILED: "TERMINAL_FAILURE",
  CANCELED: "TERMINAL_FAILURE",
  EXPIRED: "TERMINAL_FAILURE",
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
} as const satisfies Record<OrderStatus, OrderOutcome>;
export const orderOutcomeOf = <S extends OrderStatus>(
  state: S,
): (typeof ORDER_OUTCOME_BY_STATE)[S] => ORDER_OUTCOME_BY_STATE[state];

/** Path `order_ref`: a UUID of any case, lower-cased (SPEC-110 §9 publicRefInput). */
export const orderRefParamSchema = publicRefParamSchema;

/** The head both Order reads share (API-ORD-001 and API-ORD-003). */
export const orderHeadShape = {
  order_ref: lowerCaseUuidSchema,
  purpose: z.enum([
    "ENTRY_TICKET_PURCHASE",
    "KARAOKE_PURCHASE",
    "GOODS_PURCHASE",
    "ENTRY_GOODS_PURCHASE",
  ]),
  created_at: isoUtcTimestampSchema,
  total: moneySchema,
};

export const orderDetailLineSchema = z
  .strictObject({
    line_no: z.number().int().min(1),
    kind: kindSchema,
    target_ref: lowerCaseUuidSchema,
    // SPEC-100 §17 item_name_snapshot is text NOT NULL with no length rule (SPEC-110 §31 returns the purchase-time Snapshot as is), so an empty name is valid (PR #151 review). Tighten after UCR-030-005 (PR #147) is incorporated (O-1b-9).
    name: z.string(),
    quantity: z.number().int().min(1),
    unit_price: moneySchema,
    subtotal: moneySchema,
    slot: z
      .strictObject({ usage_start: isoUtcTimestampSchema, usage_end: isoUtcTimestampSchema })
      .nullable(),
  })
  // SPEC-110 §31: a KARAOKE line carries its slot, the others none.
  .refine((line) => (line.kind === "KARAOKE") === (line.slot !== null));

/** SPEC-120 §7.2: the owner projection. null when only the notification read failed (SPEC-110 §31). */
export const notificationSummarySchema = z.strictObject({
  status: z.enum(["NONE", "PENDING", "SENT", "ATTENTION_REQUIRED"]),
});

// SEC-PAY-017 step 1: characters URL parsing would strip or repair silently are refused before parsing.
const RECEIPT_URL_REFUSED_CHARACTER = /[\p{Cc}\s\\]/u;
/** A WHATWG URL parsed with no base, or `undefined` when parsing fails (a relative URL fails). */
function parseAbsoluteUrl(value: string) {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
/**
 * SEC-PAY-017 steps 1-5 (SPEC-140 §52, UCR-180-008): the parsed (normalised) host of a stored Receipt URL that has no
 * control character, white space or backslash, parses with no base URL, is `https:`, and has an empty username,
 * password and port (an explicit `:443` is emptied by the parser and passes). `undefined` otherwise. A query or a
 * fragment is not judged (a Stripe receipt URL may carry a query). Step 6, the exact match against
 * `STRIPE_RECEIPT_ALLOWED_HOSTS`, is the caller's: this module does not know the configured set.
 */
export function receiptUrlHost(value: string): string | undefined {
  if (RECEIPT_URL_REFUSED_CHARACTER.test(value)) return undefined;
  const url = parseAbsoluteUrl(value);
  if (url === undefined) return undefined;
  if (url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.port !== "") return undefined;
  return url.hostname;
}
const receiptSchema = z.strictObject({
  url: z.string().refine((value) => receiptUrlHost(value) !== undefined),
});

const confirmedEntitlementsSchema = z.strictObject({
  entry_ticket_refs: z.array(lowerCaseUuidSchema),
  reservation_ref: lowerCaseUuidSchema.nullable(),
  goods_item_refs: z.array(lowerCaseUuidSchema),
});
const emptyEntitlementsSchema = z.strictObject({
  entry_ticket_refs: z.tuple([]),
  reservation_ref: z.null(),
  goods_item_refs: z.tuple([]),
});

const confirmedBody = z
  .strictObject({
    ...orderHeadShape,
    state: z.literal("CONFIRMED"),
    outcome: z.literal(ORDER_OUTCOME_BY_STATE.CONFIRMED),
    items: z.array(orderDetailLineSchema),
    notification_summary: notificationSummarySchema.nullable(),
    receipt: receiptSchema.nullable(),
    entitlements: confirmedEntitlementsSchema,
  })
  // SPEC-110 §31: `reservation_ref` is null unless the Purpose is KARAOKE_PURCHASE (a KARAOKE_PURCHASE may still be null).
  .refine(
    (body) => body.purpose === "KARAOKE_PURCHASE" || body.entitlements.reservation_ref === null,
  );
// A state other than CONFIRMED shows no Receipt and no entitlement (BR-ORD-004, PAY-BRW-003).
const unconfirmedBody = <S extends Exclude<OrderStatus, "CONFIRMED">>(state: S) =>
  z.strictObject({
    ...orderHeadShape,
    state: z.literal(state),
    outcome: z.literal(ORDER_OUTCOME_BY_STATE[state]),
    items: z.array(orderDetailLineSchema),
    notification_summary: notificationSummarySchema.nullable(),
    receipt: z.null(),
    entitlements: emptyEntitlementsSchema,
  });

/** SPEC-110 §31 Response 200 of API-ORD-003, discriminated by `state` (§16). Every key is required; no `support_reference` (Q13). */
export const orderStatusResponseSchema = z.discriminatedUnion("state", [
  unconfirmedBody("PREPARED"),
  unconfirmedBody("AWAITING_PAYMENT"),
  confirmedBody,
  unconfirmedBody("PAYMENT_FAILED"),
  unconfirmedBody("CANCELED"),
  unconfirmedBody("EXPIRED"),
  unconfirmedBody("REVIEW_REQUIRED"),
]);
export type OrderStatusResponse = z.infer<typeof orderStatusResponseSchema>;

// SPEC-110 §12 / §31 API-ORD-001: the owner's Order list. Only `limit` and `cursor` are accepted (API-QRY-001).
export const orderListQuerySchema = listQuerySchema({});

/** An item's line: the kind, the name at purchase and the quantity only (no slot, reference or price). */
const orderListLineSchema = z.strictObject({
  kind: kindSchema,
  // SPEC-100 §17 item_name_snapshot is text NOT NULL with no length rule (SPEC-110 §31 returns the purchase-time Snapshot as is), so an empty name is valid (PR #151 review). Tighten after UCR-030-005 (PR #147) is incorporated (O-1b-9).
  name: z.string(),
  quantity: z.number().int().min(1),
});

// `outcome` follows `state` (PAY-BRW-003); the 7 keys are all of an item (SEC-API-029): no receipt or entitlements.
const orderListItemOf = <S extends OrderStatus>(state: S) =>
  z.strictObject({
    ...orderHeadShape,
    state: z.literal(state),
    outcome: z.literal(ORDER_OUTCOME_BY_STATE[state]),
    items: z.array(orderListLineSchema),
  });
export const orderListItemSchema = z.discriminatedUnion("state", [
  orderListItemOf("PREPARED"),
  orderListItemOf("AWAITING_PAYMENT"),
  orderListItemOf("CONFIRMED"),
  orderListItemOf("PAYMENT_FAILED"),
  orderListItemOf("CANCELED"),
  orderListItemOf("EXPIRED"),
  orderListItemOf("REVIEW_REQUIRED"),
]);
export type OrderListItem = z.infer<typeof orderListItemSchema>;

// SPEC-110 §30 API-ORD-002: the body is empty (`{}`), and the 200 `data` is one API-ORD-001 item (§30 Success).
export const orderCancelRequestSchema = z.strictObject({});
export type OrderCancelRequest = z.infer<typeof orderCancelRequestSchema>;
export const orderCancelResponseSchema = orderListItemSchema;
export type OrderCancelResponse = z.infer<typeof orderCancelResponseSchema>;

/** SPEC-110 §12 Response 200 of API-ORD-001: `{ items, page }`. */
export const orderListResponseSchema = listDataSchema(orderListItemSchema);
export type OrderList = z.infer<typeof orderListResponseSchema>;
