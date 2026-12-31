import type { CheckoutPaymentSession } from "@off-r39x/application/payment-webhook";

// The values that confirmation needs from a retrieved Checkout Session (PAY-CFM-015, REL-PAY-018), copied one by one: nothing
// else of the response (customer details, card data, the Session URL) can leave the adapter (OBS-PAY-002).

const STATUSES: readonly unknown[] = [null, "open", "complete", "expired"];
const PAYMENT_STATUSES: readonly unknown[] = ["paid", "unpaid", "no_payment_required"];
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9_]+$/;
const CHARGE_ID = /^ch_[A-Za-z0-9_]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Absent reads as null; `undefined` is a value of another type. */
const optionalText = (value: unknown): string | null | undefined =>
  value === undefined || value === null ? null : typeof value === "string" ? value : undefined;

/** The proven payment, or null: not expanded, not succeeded, or a shape that proves nothing. */
function paymentOf(intent: unknown): CheckoutPaymentSession["payment"] {
  if (!isRecord(intent) || intent.status !== "succeeded") return null;
  if (typeof intent.id !== "string" || !PAYMENT_INTENT_ID.test(intent.id)) return null;
  const charge = intent.latest_charge;
  if (!isRecord(charge) || charge.status !== "succeeded") return null;
  if (typeof charge.id !== "string" || !CHARGE_ID.test(charge.id)) return null;
  const created = charge.created;
  if (typeof created !== "number" || !Number.isSafeInteger(created) || created < 0) return null;
  const chargeCreatedAt = new Date(created * 1000);
  if (Number.isNaN(chargeCreatedAt.getTime())) return null;
  const receiptUrl = optionalText(charge.receipt_url);
  if (receiptUrl === undefined) return null;
  return { paymentIntentId: intent.id, chargeId: charge.id, chargeCreatedAt, receiptUrl };
}

/** Null when the response cannot be trusted: another Session, an unknown status, or a value of a type Stripe never returns. */
export function checkoutPaymentOf(id: string, session: unknown): CheckoutPaymentSession | null {
  if (!isRecord(session) || session.id !== id) return null;
  const { status, payment_status, mode, amount_total, currency } = session;
  if (!STATUSES.includes(status) || !PAYMENT_STATUSES.includes(payment_status)) return null;
  if (typeof mode !== "string") return null;
  // Null is a value (a mismatch for the caller); an absent key is not.
  if (amount_total !== null && !Number.isSafeInteger(amount_total)) return null;
  if (currency !== null && typeof currency !== "string") return null;
  const metadata = session.metadata ?? {};
  if (!isRecord(metadata)) return null;
  const clientReferenceId = optionalText(session.client_reference_id);
  const orderRef = optionalText(metadata.order_ref);
  const checkoutAttemptRef = optionalText(metadata.checkout_attempt_ref);
  if (clientReferenceId === undefined || orderRef === undefined || checkoutAttemptRef === undefined)
    return null;
  return {
    id,
    status: status as string | null,
    paymentStatus: payment_status as string,
    mode,
    amountTotal: amount_total as number | null,
    currency: currency === null ? null : currency.toUpperCase(),
    clientReferenceId,
    orderRef,
    checkoutAttemptRef,
    payment: paymentOf(session.payment_intent),
  };
}
