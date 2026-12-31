import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

// SPEC-110 §33 (UCR-110-034, UCR-110-035): the signed-in owner's Entry Ticket reads, API-TKT-001 and API-TKT-002, and the
// Entry QR, API-TKT-003 (the only schema with a QR payload; its three keys are all it answers). Every object is
// strict and every field a required key, so no ordinal, internal, owner or Staff identifier, validity, QR, Stripe ID or
// Event can be added without changing the schema (§55). The State is the stored one (SPEC-100 §24).

const ENTRY_TICKET_STATES = ["VALID", "USED", "CANCELED", "EXPIRED"] as const;

/** API-TKT-001 Query: `limit` and `cursor` only (§12). */
export const entryTicketListQuerySchema = listQuerySchema({});

/** API-TKT-002 / API-TKT-003 Path `ticket_ref` (§9). */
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

/** API-TKT-003: the Entry payload of SPEC-080 TQR-TOK-002 only (never a Karaoke one), for a VALID Ticket only. */
export const entryTicketQrResponseSchema = z.strictObject({
  ticket_ref: lowerCaseUuidSchema,
  qr_payload: z.string().regex(/^r39x1\.ent\.[A-Za-z0-9_-]{43}$/),
  state: z.literal("VALID"),
});
export type EntryTicketQr = z.infer<typeof entryTicketQrResponseSchema>;
