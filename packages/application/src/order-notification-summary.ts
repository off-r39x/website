// SPEC-120 §7.2 (owner projection), SPEC-110 §31 `notification_summary`, EML-NTF-003: the four-valued status a signed-in
// owner sees for the confirmation notification of one of their Orders. Pure: no I/O, and nothing here is an internal
// Notification State (the answer is one of the four statuses only).

export type OrderNotificationSummaryStatus = "NONE" | "PENDING" | "SENT" | "ATTENTION_REQUIRED";

/** The Purposes a summary can be projected for. Karaoke is excluded: its suppression is not decidable from rows. */
export type SummarizablePurpose =
  | "ENTRY_TICKET_PURCHASE"
  | "GOODS_PURCHASE"
  | "ENTRY_GOODS_PURCHASE";

const OWN_TYPE: Readonly<Record<SummarizablePurpose, string>> = {
  ENTRY_TICKET_PURCHASE: "ENTRY_PURCHASE_CONFIRMED",
  GOODS_PURCHASE: "GOODS_PURCHASE_CONFIRMED",
  ENTRY_GOODS_PURCHASE: "ENTRY_GOODS_PURCHASE_CONFIRMED",
};
const STATES: readonly string[] = ["PENDING", "SENT", "FAILED_RETRYABLE", "CANCELED"];

/**
 * Judged from the top (plan O-24): (1) a FAILED_RETRYABLE request of the Purpose's own type -> ATTENTION_REQUIRED;
 * (2) a confirmed Order with no request left once CANCELED ones are set aside (a missing request) -> ATTENTION_REQUIRED;
 * (3) a PENDING one -> PENDING; (4) a SENT one -> SENT; (5) otherwise NONE. Other types are ignored. A state outside
 * the four, or the Karaoke Purpose, is a defect (RangeError), never NONE.
 */
export function notificationSummaryOf(input: {
  readonly purpose: SummarizablePurpose;
  readonly confirmed: boolean;
  readonly requests: readonly { readonly type: string; readonly state: string }[];
}): OrderNotificationSummaryStatus {
  const ownType = Object.hasOwn(OWN_TYPE, input.purpose) ? OWN_TYPE[input.purpose] : undefined;
  if (ownType === undefined) throw new RangeError("The Purpose has no notification summary");
  const states: string[] = [];
  for (const request of input.requests) {
    if (request.type !== ownType) continue;
    if (!STATES.includes(request.state)) throw new RangeError("Unknown Notification State");
    states.push(request.state);
  }
  const live = states.filter((state) => state !== "CANCELED");
  if (states.includes("FAILED_RETRYABLE")) return "ATTENTION_REQUIRED";
  if (input.confirmed && live.length === 0) return "ATTENTION_REQUIRED";
  if (live.includes("PENDING")) return "PENDING";
  if (live.includes("SENT")) return "SENT";
  return "NONE";
}
