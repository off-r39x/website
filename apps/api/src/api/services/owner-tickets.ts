// SPEC-110 §33 API-TKT-001 / API-TKT-002 (UCR-110-034) application service: the signed-in owner's Entry Tickets. No
// hono, ApiFailure, routes, middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor and
// maps the result to HTTP. The store is a structural port; this layer does not import db. The DTOs are built field by
// field, so nothing else a row carries is answered (§55), and they are unvalidated: the route checks them against the
// response schema (DEV-API-003). The State and the Check-in are passed as stored, also when they disagree.
import type { ServiceResult } from "./result.ts";

type OwnerEntryTicketRecord = {
  ticketRef: string;
  state: "VALID" | "USED" | "CANCELED" | "EXPIRED";
  /** Milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  issuedAt: string;
  orderRef: string;
  offering: { offeringRef: string; name: string };
};

/** Port. Structurally satisfied by the @off-r39x/db repository, which reads `limit + 1` rows. */
export interface OwnerEntryTicketReadStore {
  listOwnerEntryTickets(input: {
    profileRef: string;
    after: { issuedAt: string; ticketRef: string } | undefined;
    limit: number;
  }): Promise<
    | {
        kind: "listed";
        /** `sortKey` is `issuedAt` in microseconds: the position of the next page. */
        tickets: readonly (OwnerEntryTicketRecord & { sortKey: string })[];
        hasMore: boolean;
      }
    | { kind: "unavailable" }
  >;
  readOwnerEntryTicket(input: { profileRef: string; ticketRef: string }): Promise<
    | {
        kind: "found";
        ticket: OwnerEntryTicketRecord & { checkIn: { checkedInAt: string } | null };
      }
    | { kind: "not_found" }
    | { kind: "unavailable" }
  >;
}

const itemOf = (ticket: OwnerEntryTicketRecord) => ({
  ticket_ref: ticket.ticketRef,
  state: ticket.state,
  offering: { offering_ref: ticket.offering.offeringRef, name: ticket.offering.name },
  order_ref: ticket.orderRef,
  issued_at: ticket.issuedAt,
});

export async function listOwnEntryTickets(
  store: OwnerEntryTicketReadStore,
  input: {
    profileRef: string;
    after: { issuedAt: string; ticketRef: string } | undefined;
    limit: number;
  },
): Promise<
  ServiceResult<{ items: unknown[]; next: { issuedAt: string; ticketRef: string } | null }>
> {
  const result = await store.listOwnerEntryTickets(input);
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  const last = result.tickets.at(-1);
  return {
    kind: "success",
    status: 200,
    data: {
      items: result.tickets.map(itemOf),
      next: result.hasMore && last ? { issuedAt: last.sortKey, ticketRef: last.ticketRef } : null,
    },
  };
}

/**
 * `profileRef` is the verified Principal's Business Profile; nothing the client sent selects the owner (DEV-API-005).
 * Another Profile's Ticket, a Ticket of an unconfirmed Order and a missing one are the same `RESOURCE_NOT_FOUND`.
 */
export async function readOwnEntryTicket(
  store: OwnerEntryTicketReadStore,
  input: { profileRef: string; ticketRef: string },
): Promise<ServiceResult<unknown>> {
  const result = await store.readOwnerEntryTicket(input);
  if (result.kind === "not_found") return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  const { ticket } = result;
  return {
    kind: "success",
    status: 200,
    data: {
      ...itemOf(ticket),
      check_in: ticket.checkIn === null ? null : { checked_in_at: ticket.checkIn.checkedInAt },
    },
  };
}
