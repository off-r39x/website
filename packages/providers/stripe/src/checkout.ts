import type {
  CheckoutSessionRequest,
  CheckoutSessionResult,
  PaymentCheckoutCreator,
} from "@off-r39x/application";
import { isSaleName, isWithinSaleAmountLimit, saleTotal } from "@off-r39x/domain";
import { RETRY_POLICIES } from "@off-r39x/reliability";
import type Stripe from "stripe";
import { client, type Logger } from "./client";
import {
  invokeStripeWrite,
  runSameKeyWrite,
  type WrapTransport,
  type WriteDeps,
} from "./same-key-write";

const REQUEST_KEYS = [
  "attemptRef",
  "cancelUrl",
  "currency",
  "expiresAt",
  "idempotencyKey",
  "lineItems",
  "orderRef",
  "successUrl",
];
const ITEM_KEYS = ["name", "quantity", "unitAmount"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVALID = { kind: "BLOCKED", errorCode: "INPUT_INVALID", invocations: 0 } as const;

type Valid = {
  readonly key: string;
  readonly attemptRef: string;
  readonly causeRef: string | null;
  readonly params: Stripe.Checkout.SessionCreateParams;
};
type Created = {
  readonly sessionId: string;
  readonly url: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly amountTotal: number;
  readonly currency: string;
  readonly livemode: boolean;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join() === keys.join();
const isInt = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;
// A lone UTF-16 surrogate is not well-formed text: the SDK's form encoding would throw on it before sending.
const hasControl = (value: string) =>
  /[\uD800-\uDFFF]/u.test(value) ||
  [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

function urlOk(value: unknown, mode: "live" | "test"): value is string {
  if (typeof value !== "string" || hasControl(value)) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    return (
      url.protocol === "https:" ||
      (mode === "test" &&
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * The Session URL must already meet the response contract's Checkout URL rule (`@off-r39x/api-contract`
 * checkoutUrlSchema): the URL parser would repair "https:host", surrounding spaces or an empty authority, and the
 * adapter returns the raw string.
 */
export function sessionUrlOk(value: unknown): value is string {
  if (typeof value !== "string" || /[\s\p{Cc}]/u.test(value) || hasControl(value)) return false;
  if (!/^https:\/\/[^/?#\\@]+(?:[/?#]|$)/i.test(value)) return false;
  return urlOk(value, "live");
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Validates and snapshots the request; every invocation sends this same frozen object (PAY-CHK-008). */
function build(input: unknown, mode: "live" | "test"): Valid | null {
  if (!isObject(input)) return null;
  // businessCauseRef is optional: a log reference only, so it is not part of the Stripe params.
  const { businessCauseRef, ...rest } = input;
  if (!hasKeys(rest, REQUEST_KEYS)) return null;
  if (
    businessCauseRef !== undefined &&
    (typeof businessCauseRef !== "string" || !UUID.test(businessCauseRef))
  )
    return null;
  const {
    idempotencyKey,
    orderRef,
    attemptRef,
    currency,
    lineItems,
    expiresAt,
    successUrl,
    cancelUrl,
  } = input;
  if (
    typeof idempotencyKey !== "string" ||
    !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey) ||
    typeof orderRef !== "string" ||
    !UUID.test(orderRef) ||
    typeof attemptRef !== "string" ||
    !UUID.test(attemptRef) ||
    typeof currency !== "string" ||
    !/^[A-Z]{3}$/.test(currency) ||
    !Array.isArray(lineItems) ||
    lineItems.length < 1 ||
    lineItems.length > 100 ||
    !isInt(expiresAt, 1) ||
    !urlOk(successUrl, mode) ||
    !urlOk(cancelUrl, mode)
  )
    return null;
  let total = 0n;
  const items: Stripe.Checkout.SessionCreateParams.LineItem[] = [];
  for (const item of lineItems as unknown[]) {
    if (!isObject(item) || !hasKeys(item, ITEM_KEYS)) return null;
    const { name, unitAmount, quantity } = item;
    if (
      typeof name !== "string" ||
      !isSaleName(name) ||
      !isInt(unitAmount, 0) ||
      !isInt(quantity, 1)
    )
      return null;
    // SPEC-070 section 8, BR-SAL-011: a unit price, a line total and the Order total above 99,999,999 are never sent.
    // BigInt, so a product beyond 2^53 cannot round into the limit. The values sent stay the Numbers read.
    const lineTotal = saleTotal([{ unitAmount: BigInt(unitAmount), quantity: BigInt(quantity) }]);
    total += lineTotal;
    if (
      !isWithinSaleAmountLimit(BigInt(unitAmount)) ||
      !isWithinSaleAmountLimit(lineTotal) ||
      !isWithinSaleAmountLimit(total)
    )
      return null;
    items.push({
      quantity,
      price_data: {
        currency: currency.toLowerCase(),
        unit_amount: unitAmount,
        product_data: { name },
      },
    });
  }
  // SPEC-070 §8: card only. API 2026-09-30.endive (stripe 23) replaced payment_method_types with
  // allowed_payment_method_types on Checkout Session create.
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    // §8: the Order Snapshot currency is charged as is; Adaptive Pricing would charge some buyers in a local currency
    // while amount_total and currency stay in the Snapshot currency (PAY-ORD-005..007, PAY-ORD-009).
    adaptive_pricing: { enabled: false },
    line_items: items,
    expires_at: expiresAt,
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: orderRef,
    metadata: { order_ref: orderRef, checkout_attempt_ref: attemptRef },
  };
  return {
    key: idempotencyKey,
    attemptRef,
    causeRef: businessCauseRef === undefined ? null : businessCauseRef.toLowerCase(),
    params: deepFreeze(structuredClone(params)),
  };
}

const MAX_SESSION_ID_LENGTH = 255;

function parseSession(
  value: unknown,
  mode: "live" | "test",
): Created | "INVALID" | "MODE_MISMATCH" {
  if (!isObject(value)) return "INVALID";
  const { id, url, created, expires_at, amount_total, currency, livemode } = value;
  const { object, mode: sessionMode, status } = value;
  if (
    object !== "checkout.session" ||
    sessionMode !== "payment" ||
    status !== "open" ||
    typeof id !== "string" ||
    // The same limit as the repositories that store the Session ID (@off-r39x/db): a longer one is an invalid answer, an unknown
    // result, not an input error of the transaction that follows (PR #175 review 6).
    id.length > MAX_SESSION_ID_LENGTH ||
    !/^cs_[A-Za-z0-9_]+$/.test(id) ||
    !sessionUrlOk(url) ||
    !isInt(created, 1) ||
    // No order of created and expires_at is required here: created + 30 minutes <= expires_at is a condition of transaction B
    // (SPEC-110 section 29 step 9) judged on the Session as answered, and an immediate Review of the reconciliation when it fails
    // (REL-PAY-015 item 1, CREATED_EXPIRY_WINDOW_MISMATCH). Calling such an answer invalid would leave it an unknown result until 30
    // minutes (PR #175 review 3).
    !isInt(expires_at, 1) ||
    !isInt(amount_total, 0) ||
    typeof currency !== "string" ||
    !/^[a-z]{3}$/.test(currency) ||
    typeof livemode !== "boolean"
  )
    return "INVALID";
  if (livemode !== (mode === "live")) return "MODE_MISMATCH";
  return {
    sessionId: id,
    url,
    createdAt: created,
    expiresAt: expires_at,
    amountTotal: amount_total,
    currency: currency.toUpperCase(),
    livemode,
  };
}

export function createStripeCheckoutCreator(
  secret: string,
  expectedMode: "live" | "test",
  logger?: Logger,
  transport?: typeof fetch,
  deps: Partial<WriteDeps> = {},
): PaymentCheckoutCreator {
  if (expectedMode !== "live" && expectedMode !== "test") throw new Error("Invalid checkout mode");
  const resolved: WriteDeps = {
    now: deps.now ?? (() => performance.now()),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    random: deps.random ?? Math.random,
  };
  return {
    async createCheckoutSession(
      request: CheckoutSessionRequest,
      options?: {
        readonly deadlineAt?: number;
        readonly maxInvocations?: number;
        readonly signal?: AbortSignal;
      },
    ): Promise<CheckoutSessionResult> {
      // The scheduled reconciliation's one invocation (SPEC-150 section 21.2): a value that is not a positive integer sends nothing.
      if (
        options !== undefined &&
        "maxInvocations" in options &&
        options.maxInvocations !== undefined &&
        !isInt(options.maxInvocations, 1)
      )
        return INVALID;
      // The reconciliation item's signal (REL-REC-002): anything else sends nothing.
      const signal = options?.signal;
      if (signal !== undefined && !(signal instanceof AbortSignal)) return INVALID;
      let valid: Valid | null = null;
      try {
        valid = build(request, expectedMode);
      } catch {
        valid = null;
      }
      if (!valid) return INVALID;
      const { key, attemptRef, causeRef, params } = valid;
      const send = (wrap: WrapTransport) =>
        client(secret, wrap(transport ?? fetch)).checkout.sessions.create(params, {
          idempotencyKey: key,
        });
      const result = await runSameKeyWrite<Created>({
        invoke: (deadlineAt, onSent) =>
          invokeStripeWrite(
            send,
            (value) => parseSession(value, expectedMode),
            deadlineAt,
            resolved.now,
            onSent,
            signal,
          ),
        deps: resolved,
        policy: RETRY_POLICIES.stripeCheckout,
        ...(logger ? { logger } : {}),
        callEvent: "payment.checkout.provider_call",
        targetType: "CHECKOUT_ATTEMPT",
        targetRef: attemptRef.toLowerCase(),
        businessCauseRef: causeRef,
        // REL-PAY-013, SPEC-150 section 21.1: the caller's absolute deadline, in addition to the 30 second budget.
        ...(options && "deadlineAt" in options ? { deadlineAt: options.deadlineAt } : {}),
        ...(options && options.maxInvocations !== undefined
          ? { maxInvocations: options.maxInvocations }
          : {}),
        ...(signal ? { signal } : {}),
      });
      if (result.kind === "SUCCEEDED")
        return { kind: "SUCCEEDED", ...result.value, invocations: result.invocations };
      return result;
    },
  };
}
