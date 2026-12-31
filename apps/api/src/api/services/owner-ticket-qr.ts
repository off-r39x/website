// SPEC-110 §33 API-TKT-003 (UCR-110-035) application service: the Entry QR of the signed-in owner's Ticket, issued on the
// first display and the same afterwards (TQR-TOK-010, TQR-TOK-014). No hono, ApiFailure, routes or middleware here
// (DEV-DEP-001), and the store is a structural port. The keys come only from the keyring the caller gives.
//
// The rule this file keeps: a Token that exists but cannot be reopened is never treated as "no Token", so no failure of
// a stored one leads to a new one (REL-TQR-007). A payload leaves only in `data` of a success; a refusal, a review and a
// thrown error carry none (REL-TQR-011, SEC-QR-001), and it is always the one reopened from a committed row, never the
// one held while issuing.
import { timingSafeEqual } from "node:crypto";
import {
  issueQrTokenMaterial,
  QrCryptoError,
  type QrKeyring,
  type QrSecureRandom,
  qrLookupDigestsForRead,
  recoverQrPayload,
} from "@off-r39x/security";

type TicketInput = { profileRef: string; ticketRef: string };
type TicketState = "VALID" | "USED" | "CANCELED" | "EXPIRED";
type TokenRow = {
  lookupDigest: Uint8Array;
  protectedTokenMaterial: Uint8Array;
  protectionKeyVersion: number;
};
type StoppedTicket = { kind: "ticket_state"; state: TicketState; checkedIn: boolean };
type Condition = "AEAD_AUTHENTICATION_FAILED" | "MALFORMED_ENVELOPE" | "LOOKUP_DIGEST_MISMATCH";
type ReviewAction = "OPEN" | "RECURRENCE" | "DEDUPE";

/** Port. Structurally satisfied by the @off-r39x/db repository. */
export interface OwnerTicketQrStore {
  /** The owner-safe lookup the route makes before Stage 3. */
  findOwnerTicket(
    input: TicketInput,
  ): Promise<{ kind: "found" } | { kind: "not_found" } | { kind: "unavailable" }>;
  readOwnerTicketQr(input: TicketInput): Promise<
    | {
        kind: "found";
        ticketInternalId: bigint;
        state: TicketState;
        checkedIn: boolean;
        activeToken: TokenRow | null;
      }
    | { kind: "not_found" }
    | { kind: "unavailable" }
  >;
  provisionEntryQrToken(
    input: TicketInput & { issue: () => TokenRow },
  ): Promise<
    | { kind: "active"; token: TokenRow; created: boolean }
    | StoppedTicket
    | { kind: "not_found" }
    | { kind: "unavailable" }
    | { kind: "commit_unknown" }
  >;
  openQrTokenCorrelationCase(
    input: TicketInput & { inspect: (token: TokenRow) => Condition | undefined },
  ): Promise<
    | { kind: "review"; caseRef: string; action: ReviewAction }
    | { kind: "recovered"; token: TokenRow }
    | StoppedTicket
    | { kind: "no_active_token" }
    | { kind: "not_found" }
    | { kind: "unavailable" }
    | { kind: "commit_unknown" }
  >;
}

export interface OwnerTicketQrDeps {
  readonly store: OwnerTicketQrStore;
  readonly keyring: QrKeyring;
  /** The secure random port; the system source when absent (SEC-QR-005). */
  readonly random?: QrSecureRandom | undefined;
}

export type OwnEntryQrAnswer =
  /** `data` is unvalidated: the route checks it against the response schema (DEV-API-003). */
  | { kind: "success"; status: 200; data: unknown }
  | { kind: "rejected"; code: "RESOURCE_NOT_FOUND" | "STATE_CONFLICT" }
  /** A VALID Ticket that has a Check-in: 409 CONSISTENCY_REVIEW_REQUIRED, and this Operation opens no Case. */
  | { kind: "checkin_inconsistent" }
  /** The Case is committed: 409 CONSISTENCY_REVIEW_REQUIRED. */
  | {
      kind: "review_required";
      review: {
        action: ReviewAction;
        caseRef: string;
        reasonCode: "TQR_TOKEN_CORRELATION_INCONSISTENT";
      };
    }
  | {
      kind: "temporary";
      code: "DATABASE_TEMPORARY_FAILURE" | "TEMPORARY_UNAVAILABLE";
      /** Set when the QR key control stopped the display: the failure_class of its fail-closed event (SPEC-150 §30). */
      qrKeyRefusal?: "CONSISTENCY_FAILURE" | "SECURITY_FAILURE";
    }
  /** A Token could not be reopened and opening its Case threw: the route records the refusal, then throws `error`. */
  | { kind: "case_failed"; error: unknown };

export type OwnEntryQrResult = {
  answer: OwnEntryQrAnswer;
  /** This request issued the Token and its COMMIT was acknowledged. */
  provisioned: boolean;
};

const NOT_FOUND = { kind: "rejected", code: "RESOURCE_NOT_FOUND" } as const;
const DATABASE_TEMPORARY = { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" } as const;

/** Items 2 and 3 of the order: a terminal State first, whatever the Check-in; undefined for a displayable Ticket. */
function stoppedAnswer(ticket: {
  state: TicketState;
  checkedIn: boolean;
}): OwnEntryQrAnswer | undefined {
  if (ticket.state !== "VALID") return { kind: "rejected", code: "STATE_CONFLICT" };
  return ticket.checkedIn ? { kind: "checkin_inconsistent" } : undefined;
}

type Reopened =
  | { kind: "payload"; payload: string }
  | { kind: "key_not_allowed" }
  | { kind: "unrecoverable"; condition: Condition };

/** REL-TQR-002 / REL-TQR-007: the payload of a stored Token, checked against the digest of its row. */
function reopen(keyring: QrKeyring, ticketInternalId: bigint, token: TokenRow): Reopened {
  let payload: string;
  try {
    payload = recoverQrPayload(keyring, {
      purpose: "ENTRY",
      ticketInternalId,
      protectionKeyVersion: token.protectionKeyVersion,
      protectedTokenMaterial: token.protectedTokenMaterial,
    });
  } catch (error) {
    if (error instanceof QrCryptoError) {
      if (error.code === "KEY_VERSION_NOT_ALLOWED") return { kind: "key_not_allowed" };
      if (error.code === "AUTHENTICATION_FAILED")
        return { kind: "unrecoverable", condition: "AEAD_AUTHENTICATION_FAILED" };
      if (error.code === "MALFORMED_ENVELOPE")
        return { kind: "unrecoverable", condition: "MALFORMED_ENVELOPE" };
    }
    throw error;
  }
  const expected = qrLookupDigestsForRead(keyring, payload).find(
    ({ version }) => version === token.protectionKeyVersion,
  )?.digest;
  return expected !== undefined &&
    expected.length === token.lookupDigest.length &&
    timingSafeEqual(expected, token.lookupDigest)
    ? { kind: "payload", payload }
    : { kind: "unrecoverable", condition: "LOOKUP_DIGEST_MISMATCH" };
}

/**
 * The answer for a Ticket the route's lookup found. `profileRef` is the verified Principal's Business Profile; nothing
 * the client sent selects the owner (DEV-API-005).
 */
export async function readOwnEntryQr(
  deps: OwnerTicketQrDeps,
  input: TicketInput,
): Promise<OwnEntryQrResult> {
  const { store, keyring } = deps;
  const { profileRef, ticketRef } = input;
  const answered = (answer: OwnEntryQrAnswer, provisioned = false): OwnEntryQrResult => ({
    answer,
    provisioned,
  });

  const found = await store.readOwnerTicketQr({ profileRef, ticketRef });
  if (found.kind === "not_found") return answered(NOT_FOUND);
  if (found.kind === "unavailable") return answered(DATABASE_TEMPORARY);
  const { ticketInternalId } = found;

  const display = (payload: string): OwnEntryQrAnswer => ({
    kind: "success",
    status: 200,
    data: { ticket_ref: ticketRef, qr_payload: payload, state: "VALID" },
  });
  const keyNotAllowed: OwnEntryQrAnswer = {
    kind: "temporary",
    code: "TEMPORARY_UNAVAILABLE",
    qrKeyRefusal: "SECURITY_FAILURE",
  };

  /** Item 4: the answer for an ACTIVE Token. */
  const answerFor = async (token: TokenRow): Promise<OwnEntryQrAnswer> => {
    const reopened = reopen(keyring, ticketInternalId, token);
    if (reopened.kind === "payload") return display(reopened.payload);
    if (reopened.kind === "key_not_allowed") return keyNotAllowed;
    let review: Awaited<ReturnType<OwnerTicketQrStore["openQrTokenCorrelationCase"]>>;
    try {
      review = await store.openQrTokenCorrelationCase({
        profileRef,
        ticketRef,
        inspect: (current) => {
          const again = reopen(keyring, ticketInternalId, current);
          return again.kind === "unrecoverable" ? again.condition : undefined;
        },
      });
    } catch (error) {
      return { kind: "case_failed", error };
    }
    switch (review.kind) {
      case "review":
        return {
          kind: "review_required",
          review: {
            action: review.action,
            caseRef: review.caseRef,
            reasonCode: "TQR_TOKEN_CORRELATION_INCONSISTENT",
          },
        };
      case "recovered": {
        // Replaced since the first read. It is judged once more, with the function that has just accepted it.
        const again = reopen(keyring, ticketInternalId, review.token);
        if (again.kind === "payload") return display(again.payload);
        if (again.kind === "key_not_allowed") return keyNotAllowed;
        throw new Error("A Token that needs no Case could not be reopened");
      }
      case "ticket_state": {
        const stopped = stoppedAnswer(review);
        if (stopped === undefined) throw new Error("A displayable Ticket was reported as stopped");
        return stopped;
      }
      case "not_found":
        return NOT_FOUND;
      case "no_active_token":
        return DATABASE_TEMPORARY;
      default:
        // No Case is known to be committed: no 409 and no lifecycle event (OBS-REC-007).
        return { ...DATABASE_TEMPORARY, qrKeyRefusal: "CONSISTENCY_FAILURE" };
    }
  };

  const stopped = stoppedAnswer(found);
  if (stopped !== undefined) return answered(stopped);
  if (found.activeToken !== null) return answered(await answerFor(found.activeToken));

  let issued: Awaited<ReturnType<OwnerTicketQrStore["provisionEntryQrToken"]>>;
  try {
    issued = await store.provisionEntryQrToken({
      profileRef,
      ticketRef,
      issue: () => {
        const { lookupDigest, protectedTokenMaterial, protectionKeyVersion } = issueQrTokenMaterial(
          keyring,
          { purpose: "ENTRY", ticketInternalId },
          deps.random === undefined ? undefined : { random: deps.random },
        );
        return { lookupDigest, protectedTokenMaterial, protectionKeyVersion };
      },
    });
  } catch (error) {
    // TQR-TOK-011: nothing was written, and the Order and the Ticket are untouched.
    if (error instanceof QrCryptoError && error.code === "RANDOM_SOURCE_FAILURE")
      return answered({ kind: "temporary", code: "TEMPORARY_UNAVAILABLE" });
    throw error;
  }
  switch (issued.kind) {
    case "active":
      return answered(await answerFor(issued.token), issued.created);
    case "ticket_state": {
      const state = stoppedAnswer(issued);
      if (state === undefined) throw new Error("A displayable Ticket was reported as stopped");
      return answered(state);
    }
    case "not_found":
      return answered(NOT_FOUND);
    case "unavailable":
      return answered(DATABASE_TEMPORARY);
    case "commit_unknown": {
      // REL-DB-006 to 008: one read on another connection; the issue is not repeated in this request.
      const current = await store.readOwnerTicketQr({ profileRef, ticketRef });
      if (current.kind === "not_found") return answered(NOT_FOUND);
      if (current.kind === "unavailable") return answered(DATABASE_TEMPORARY);
      const state = stoppedAnswer(current);
      if (state !== undefined) return answered(state);
      return answered(
        current.activeToken === null ? DATABASE_TEMPORARY : await answerFor(current.activeToken),
      );
    }
  }
}
