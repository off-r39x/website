// SPEC-110 §33 API-TKT-003 (UCR-110-035), SPEC-100 §25 / §48, SPEC-150 REL-TQR-001 / REL-REC-023: the database side of the
// signed-in owner's Entry QR. Database work only: this module knows no key and no payload. The material of a new Token
// and the check of a stored one are functions of the caller, which receive and return bytes only.
//
// The owner condition is the one of the Ticket reads (owner-tickets.ts): the Ticket's owner and a CONFIRMED Order are in
// every WHERE, so another Profile's Ticket, a Ticket of an unconfirmed Order and a missing one are all zero rows. No row
// is locked explicitly (the runtime holds no UPDATE on entry_tickets):
//   - Two first issues: ux_qr_tokens_entry_active is the named conflict target, the loser waits, inserts no row and reads
//     the winner's Token in a SEPARATE statement (the snapshot of its INSERT does not contain it).
//   - A Check-in: the foreign key check of the INSERT takes FOR KEY SHARE on the Ticket and waits for the Check-in's FOR
//     UPDATE; the separate statement then sees the new State, and the INSERT is rolled back to its savepoint.
//   - A rotation during the recording of a Case: the foreign key check of the Case INSERT takes the same FOR KEY SHARE and
//     waits for the rotation's FOR UPDATE (REL-TQR-003); the separate statement then reads the new Token, and the INSERT is
//     rolled back to its savepoint. A rotation that starts after the INSERT waits for the COMMIT of the Case. A new Token
//     that cannot be restored either is recorded from the start, with its own condition, never with the replaced one's.
//   - uq_qr_tokens_lookup_digest is not a conflict target: that 23505 is a defect and is thrown.
// Nothing here changes a Ticket, or revokes or re-encrypts a Token. No reference, digest or material is logged.

import { performance } from "node:perf_hooks";
import type { QrTokenCorrelationCondition } from "@off-r39x/application/review-case";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { openQrTokenCorrelationCase } from "../consistency-review-cases.ts";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";

export type OwnerTicketQrInput = {
  /** The Public Reference of the verified Principal's Business Profile (lowercase UUID). */
  profileRef: string;
  /** The Public Reference of the Ticket (lowercase UUID). */
  ticketRef: string;
};

export type EntryQrTicketState = "VALID" | "USED" | "CANCELED" | "EXPIRED";

/** The stored columns of a Token that reopen its payload; also what a first issue writes. Never a payload. */
export type EntryQrTokenRow = {
  lookupDigest: Uint8Array;
  protectedTokenMaterial: Uint8Array;
  protectionKeyVersion: number;
};

export type OwnerTicketLookup = { kind: "found" } | { kind: "not_found" } | { kind: "unavailable" };

export type OwnerTicketQrRead =
  | {
      kind: "found";
      /** The Ticket the envelope is bound to (its AAD). Never answered or logged. */
      ticketInternalId: bigint;
      state: EntryQrTicketState;
      checkedIn: boolean;
      activeToken: EntryQrTokenRow | null;
    }
  | { kind: "not_found" }
  | { kind: "unavailable" };

type TicketStateFound = { kind: "ticket_state"; state: EntryQrTicketState; checkedIn: boolean };

export type EntryQrProvision =
  /** Committed. `created` is false when the Token of another request was read. */
  | { kind: "active"; token: EntryQrTokenRow; created: boolean }
  /** The Ticket is terminal or has a Check-in; nothing was written. */
  | TicketStateFound
  | { kind: "not_found" }
  | { kind: "unavailable" }
  | { kind: "commit_unknown" };

export type QrTokenCorrelationReview =
  /** The Case is committed. */
  | { kind: "review"; caseRef: string; action: "OPEN" | "RECURRENCE" | "DEDUPE" }
  /** The ACTIVE Token read in the transaction needs no Case (it was replaced since the caller read it). */
  | { kind: "recovered"; token: EntryQrTokenRow }
  | TicketStateFound
  | { kind: "no_active_token" }
  | { kind: "not_found" }
  | { kind: "unavailable" }
  | { kind: "commit_unknown" };

const FIND_QUERY = "owner_ticket_qr.find_ticket";
const READ_QUERY = "owner_ticket_qr.read_qr";
const PROVISION_QUERY = "owner_ticket_qr.provision_token";
const CASE_QUERY = "owner_ticket_qr.open_case";
const CASE_REASON = "TQR_TOKEN_CORRELATION_INCONSISTENT";

// $1 is the Ticket and $2 the Profile in every statement.
const OWNED_TICKET = `
  FROM app.entry_tickets t
  JOIN app.business_profiles p ON p.id = t.owner_profile_id
  JOIN app.orders o ON o.id = t.order_id`;
const OWNED_WHERE = `
  WHERE t.public_ref = $1::uuid AND p.public_ref = $2::uuid AND o.state = 'CONFIRMED'`;

const FIND_STATEMENT = `SELECT 1 AS found${OWNED_TICKET}${OWNED_WHERE}`;

// ux_qr_tokens_entry_active and the UNIQUE of entry_checkins keep this at zero or one row.
const QR_COLUMNS = `t.id::text AS ticket_id, t.state,
    EXISTS (SELECT 1 FROM app.entry_checkins c WHERE c.entry_ticket_id = t.id) AS checked_in,
    q.lookup_digest, q.protected_token_material, q.protection_key_version`;
const QR_SOURCE = `${OWNED_TICKET}
  LEFT JOIN app.qr_tokens q ON q.entry_ticket_id = t.id AND q.lifecycle_state = 'ACTIVE'${OWNED_WHERE}`;
const READ_STATEMENT = `SELECT ${QR_COLUMNS}${QR_SOURCE}`;

// REL-REC-023: the epoch (resolved Cases of the reason and Ticket + 1) is counted in the statement that reads the Token.
const CASE_STATEMENT = `SELECT ${QR_COLUMNS}, t.public_ref::text AS ticket_ref,
    (SELECT count(*)::int + 1 FROM app.consistency_review_cases r
      WHERE r.entry_ticket_id = t.id AND r.reason_code = '${CASE_REASON}'
        AND r.resolved_at IS NOT NULL) AS epoch${QR_SOURCE}`;

const INSERT_STATEMENT = `
  INSERT INTO app.qr_tokens (format_version, purpose, entry_ticket_id, lifecycle_state, lookup_digest,
    protected_token_material, protection_key_version)
  SELECT 'r39x1', 'ENTRY', t.id, 'ACTIVE', $3::bytea, $4::bytea, $5::int${OWNED_TICKET}${OWNED_WHERE}
    AND t.state = 'VALID'
    AND NOT EXISTS (SELECT 1 FROM app.entry_checkins c WHERE c.entry_ticket_id = t.id)
  ON CONFLICT (entry_ticket_id) WHERE lifecycle_state = 'ACTIVE' AND entry_ticket_id IS NOT NULL DO NOTHING`;

type QrRow = {
  ticket_id: string;
  state: EntryQrTicketState;
  checked_in: boolean;
  lookup_digest: Buffer | null;
  protected_token_material: Buffer | null;
  protection_key_version: number | null;
};

// The three columns are NOT NULL, so they are null together: the LEFT JOIN found no ACTIVE Token.
function activeTokenOf(row: QrRow): EntryQrTokenRow | null {
  if (
    row.lookup_digest === null ||
    row.protected_token_material === null ||
    row.protection_key_version === null
  )
    return null;
  return {
    lookupDigest: row.lookup_digest,
    protectedTokenMaterial: row.protected_token_material,
    protectionKeyVersion: row.protection_key_version,
  };
}

/** The row still holds the Token of an earlier read: neither rotated nor re-encrypted in between. */
function holdsSameToken(earlier: QrRow, later: QrRow | undefined): boolean {
  const a = activeTokenOf(earlier);
  const b = later === undefined ? null : activeTokenOf(later);
  return (
    a !== null &&
    b !== null &&
    a.protectionKeyVersion === b.protectionKeyVersion &&
    Buffer.compare(a.lookupDigest, b.lookupDigest) === 0 &&
    Buffer.compare(a.protectedTokenMaterial, b.protectedTokenMaterial) === 0
  );
}

/** The State or Check-in that stops the display (SPEC-110 §33, items 2 and 3); undefined for a displayable Ticket. */
function stoppingStateOf(row: QrRow): TicketStateFound | undefined {
  return row.state === "VALID" && !row.checked_in
    ? undefined
    : { kind: "ticket_state", state: row.state, checkedIn: row.checked_in };
}

export function createOwnerTicketQrRepository(pool: Pool) {
  // The first row, null for a temporary failure; any other failure is thrown (500). Nothing else records it.
  const read = async <R extends QueryResultRow>(
    queryName: string,
    statement: string,
    input: OwnerTicketQrInput,
  ): Promise<R | undefined | null> => {
    const startedAt = performance.now();
    try {
      return (await pool.query<R>(statement, [input.ticketRef, input.profileRef])).rows[0];
    } catch (error) {
      const typed = typeDirectQueryFailure(error);
      logDirectQueryFailure(pool, typed, { queryName, startedAt });
      if (isDatabaseTemporaryFailure(typed)) return null;
      throw error;
    }
  };

  // transaction() records its own failures; only a temporary one becomes a result (REL-DB-009).
  const run = async <T>(
    queryName: string,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T | { kind: "unavailable" } | { kind: "commit_unknown" }> => {
    try {
      const done = await transaction(pool, work, { queryName });
      return done.status === "committed" ? done.value : { kind: "commit_unknown" };
    } catch (error) {
      if (isDatabaseTemporaryFailure(error)) return { kind: "unavailable" };
      throw error;
    }
  };

  return {
    /** The owner-safe lookup before Stage 3 (API-RLC-007): existence only. */
    async findOwnerTicket(input: OwnerTicketQrInput): Promise<OwnerTicketLookup> {
      const row = await read<{ found: number }>(FIND_QUERY, FIND_STATEMENT, input);
      if (row === null) return { kind: "unavailable" };
      return row === undefined ? { kind: "not_found" } : { kind: "found" };
    },

    /** The Ticket's State, Check-in and ACTIVE Token in one statement, so one snapshot (DEV-DB-008). */
    async readOwnerTicketQr(input: OwnerTicketQrInput): Promise<OwnerTicketQrRead> {
      const row = await read<QrRow>(READ_QUERY, READ_STATEMENT, input);
      if (row === null) return { kind: "unavailable" };
      if (row === undefined) return { kind: "not_found" };
      return {
        kind: "found",
        ticketInternalId: BigInt(row.ticket_id),
        state: row.state,
        checkedIn: row.checked_in,
        activeToken: activeTokenOf(row),
      };
    },

    /**
     * TQR-TOK-010 / REL-TQR-001: the first Token of the Ticket, or the ACTIVE one another request issued. `issue` is
     * called once per transaction attempt: a retried attempt was rolled back and none of its material was answered.
     */
    async provisionEntryQrToken(
      input: OwnerTicketQrInput & { issue: () => EntryQrTokenRow },
    ): Promise<EntryQrProvision> {
      const issueFailures: unknown[] = [];
      const issueOnce = async (
        client: PoolClient,
      ): Promise<EntryQrProvision | { kind: "no_active_token" }> => {
        issueFailures.length = 0;
        let material: EntryQrTokenRow;
        try {
          material = input.issue();
        } catch (error) {
          // Not a database failure, so the transaction ends without being recorded as one. Nothing was written, so the
          // error is thrown below whatever the end of the transaction was.
          issueFailures.push(error);
          return { kind: "no_active_token" };
        }
        // The savepoint undoes the INSERT without failing the transaction, which would be logged as a database failure.
        await client.query("SAVEPOINT entry_qr_issue");
        const inserted = await client.query(INSERT_STATEMENT, [
          input.ticketRef,
          input.profileRef,
          Buffer.from(material.lookupDigest),
          Buffer.from(material.protectedTokenMaterial),
          material.protectionKeyVersion,
        ]);
        const created = inserted.rowCount === 1;
        const row = (await client.query<QrRow>(READ_STATEMENT, [input.ticketRef, input.profileRef]))
          .rows[0];
        const stopped = row === undefined ? ({ kind: "not_found" } as const) : stoppingStateOf(row);
        if (stopped !== undefined) {
          if (created) await client.query("ROLLBACK TO SAVEPOINT entry_qr_issue");
          return stopped;
        }
        const token = row === undefined ? null : activeTokenOf(row);
        return token === null ? { kind: "no_active_token" } : { kind: "active", token, created };
      };
      // No Token although the INSERT met one: it was revoked in between. One more transaction, then a retryable answer.
      for (let pass = 1; pass <= 2; pass++) {
        const result = await run(PROVISION_QUERY, issueOnce);
        if (issueFailures.length > 0) throw issueFailures[0];
        if (result.kind !== "no_active_token") return result;
      }
      return { kind: "unavailable" };
    },

    /**
     * REL-REC-023: reads the ACTIVE Token and the epoch again in one statement, opens the Case when `inspect` still names a
     * condition, and reads the Token once more after the INSERT: a Token rotated in between leaves no Case. When the new
     * Token cannot be restored either, everything is done once more for that Token; if that one is replaced by yet another
     * Token that cannot be restored, the result is unavailable. `inspect` returns undefined for a Token that needs no Case.
     */
    async openQrTokenCorrelationCase(
      input: OwnerTicketQrInput & {
        inspect: (token: EntryQrTokenRow) => QrTokenCorrelationCondition | undefined;
      },
    ): Promise<QrTokenCorrelationReview> {
      // The condition of the Case, or the answer of a Ticket or Token that needs none.
      const assess = (
        row: QrRow | undefined,
      ):
        | { kind: "unreadable"; condition: QrTokenCorrelationCondition }
        | Exclude<QrTokenCorrelationReview, { kind: "review" }> => {
        if (row === undefined) return { kind: "not_found" };
        const stopped = stoppingStateOf(row);
        if (stopped !== undefined) return stopped;
        const token = activeTokenOf(row);
        if (token === null) return { kind: "no_active_token" };
        const condition = input.inspect(token);
        return condition === undefined
          ? { kind: "recovered", token }
          : { kind: "unreadable", condition };
      };
      return run(CASE_QUERY, async (client): Promise<QrTokenCorrelationReview> => {
        const params = [input.ticketRef, input.profileRef];
        for (let pass = 1; pass <= 2; pass++) {
          const row = (
            await client.query<QrRow & { ticket_ref: string; epoch: number }>(
              CASE_STATEMENT,
              params,
            )
          ).rows[0];
          if (row === undefined) return { kind: "not_found" };
          const before = assess(row);
          if (before.kind !== "unreadable") return before;
          await client.query("SAVEPOINT entry_qr_case");
          const opened = await openQrTokenCorrelationCase(client, {
            entryTicketId: BigInt(row.ticket_id),
            ticketRef: row.ticket_ref,
            epoch: row.epoch,
            condition: before.condition,
          });
          const current = (await client.query<QrRow>(READ_STATEMENT, params)).rows[0];
          const after = assess(current);
          if (after.kind === "unreadable" && holdsSameToken(row, current)) {
            // OBS-REC-005: a new Case is OPEN, or RECURRENCE from epoch 2 (REL-REC-013); a converged one is DEDUPE.
            const action =
              opened.status === "existing" ? "DEDUPE" : row.epoch >= 2 ? "RECURRENCE" : "OPEN";
            return { kind: "review", caseRef: opened.caseRef, action };
          }
          // This also releases the FOR KEY SHARE of the INSERT, so the next pass reads and records from the start.
          await client.query("ROLLBACK TO SAVEPOINT entry_qr_case");
          if (after.kind !== "unreadable") return after;
        }
        return { kind: "unavailable" };
      });
    },
  };
}
