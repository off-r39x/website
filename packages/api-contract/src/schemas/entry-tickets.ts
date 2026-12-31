import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

// SPEC-110 §33 (UCR-110-034): the signed-in owner's Entry Ticket reads, API-TKT-001 and API-TKT-002. Every object is
// strict and every field a required key, so no ordinal, internal, owner or Staff identifier, validity, QR, Stripe ID or
// Event can be added without changing the schema (§55). The State is the stored one (SPEC-100 §24).

const ENTRY_TICKET_STATES = ["VALID", "USED", "CANCELED", "EXPIRED"] as const;

/** API-TKT-001 Query: `limit` and `cursor` only (§12). */
export const entryTicketListQuerySchema = listQuerySchema({});

/** API-TKT-002 Path `ticket_ref` (§9). */
export const ticketRefParamSchema = publicRefParamSchema;

const itemShape = {
  ticket_ref: lowerCaseUuidSchema,
  state: z.enum(ENTRY_TICKET_STATES),
  offering: z.strictObject({ offering_ref: lowerCaseUuidSchema, name: z.string() }),
  order_ref: lowerCaseUuidSchema,
  issued_at: isoUtcTimestampSchema,
};

export const entryTicketListResponseSchema = listDataSchema(z.strictObject(itemShape));
export type EntryTicketList = z.infer<typeof entryTicketListResponseSchema>;

/** The list item and `check_in`: the Entry Check-in of the Ticket, or null. */
export const entryTicketDetailResponseSchema = z.strictObject({
  ...itemShape,
  check_in: z.strictObject({ checked_in_at: isoUtcTimestampSchema }).nullable(),
});
export type EntryTicketDetail = z.infer<typeof entryTicketDetailResponseSchema>;
