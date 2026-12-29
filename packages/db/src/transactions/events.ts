// SPEC-110 §46 API-ADM-CNT-001 / 002, §41 API-ADM-READ-004, UCR-110-030, SPEC-100 app.events: the Administrator's read and update of
// the Event's public fields. Who may call is decided by the Capability guard before this module is reached.
//
// The read is ONE autocommit statement (no transaction, no lock, no write) and returns at most one Event: none and two or more are
// reported, never picked from. The update is one transaction (DB-IDM-002): SAVEPOINT `event_update`, the replay record claim (before
// the business row lock), the Event's `FOR UPDATE` with the `expected_updated_at` comparison (DB-TIM-004), the period and the
// changed fields, the UPDATE, the Audit Event, the record's result. A refusal rolls back to the SAVEPOINT, so the transaction
// commits empty (no record, no Audit Event, API-IDM-004). `acceptsDetail` (the response schema, which this package does not know) is
// asked before the commit on the update, NOOP and replay paths (API-ADM-READ-004). Nothing is DELETEd.

import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import { defineAuditChange, insertAuditEvent } from "../audit-events.ts";
import {
  DatabaseUnavailableError,
  isDatabaseTemporaryFailure,
  typeDirectQueryFailure,
} from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
} from "../idempotency-records.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  expectedUpdatedAtParameter,
  timestampWireSql,
  updatedAtWireSql,
} from "../updated-at.ts";

/** The edit fields of API-ADM-CNT-002 (wire and column names are the same), in the order of the Audit's `changed_fields`. */
const FIELDS = [
  "name",
  "summary",
  "starts_at",
  "ends_at",
  "venue_name",
  "venue_details",
  "access_information",
  "participant_notices",
] as const;
type EventField = (typeof FIELDS)[number];

/** The eleven wire items. A time outside the years 0001-9999 is 'out-of-range' (timestampWireSql), which the schema refuses. */
export type AdminEventRow = {
  event_ref: string;
  name: string;
  summary: string | null;
  starts_at: string | null;
  ends_at: string | null;
  venue_name: string | null;
  venue_details: string | null;
  access_information: string | null;
  participant_notices: string | null;
  business_timezone: string;
  updated_at: string;
};

export type AdminEventRead =
  | { kind: "found"; event: AdminEventRow }
  | { kind: "none" | "multiple" | "unavailable" };

export type EventTransportClaim = {
  /** The Public Reference of the Actor's Business Profile (lowercase UUID). */
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
};

export type EventUpdateInput = {
  claim: EventTransportClaim;
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
  /** Only the edit fields the request holds: null, the empty string and absence differ. */
  changes: Partial<Record<EventField, string | null>>;
  /** Present only when the request holds `expected_updated_at`; without it nothing is compared (the later write wins). */
  expectedUpdatedAt?: string | undefined;
  /** Does the detail satisfy the response schema? Asked before the commit. */
  acceptsDetail: (event: AdminEventRow) => boolean;
};

export type EventUpdateResult =
  | { status: "updated" | "unchanged" | "replay"; event: AdminEventRow }
  | {
      status:
        | "reused"
        | "conflict"
        | "period_violation"
        | "none"
        | "multiple"
        | "stored_value_invalid"
        | "unavailable"
        | "commit_unknown";
    }
  /**
   * SPEC-160 §36.1 / §42: the Audit Event insert failed, so the whole update rolled back. `temporary` is a temporary database
   * failure; the caller records the Audit persistence failure (OBS-ALT-035).
   */
  | { status: "audit_write_failed"; failure: "temporary" | "unexpected" };

/**
 * The errors the Audit Event insert threw, over every attempt of transaction(). Only the error that ends the transaction counts as
 * an Audit persistence failure (SPEC-160 §42): an insert that failed and then succeeded on a retry, or an attempt that failed
 * elsewhere after it, does not.
 */
type AuditFailures = WeakSet<object>;

const OPERATION_ID = "API-ADM-CNT-002";
const CAPABILITY = "public_content.manage";
const READ_QUERY = "events.read_admin";
const UPDATE_QUERY = "events.update";
const SAVEPOINT = "event_update";
const RESULT_TYPE = "EVENT";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// SPEC-160 §35: the changed field names only, never a value.
const EVENT_AUDIT_CHANGE = defineAuditChange({
  operationIds: [OPERATION_ID],
  states: [],
  fields: FIELDS,
  summary: {},
});

const WIRE_COLUMNS = `public_ref::text AS event_ref, name, summary,
  ${timestampWireSql("starts_at")} AS starts_at, ${timestampWireSql("ends_at")} AS ends_at,
  venue_name, venue_details, access_information, participant_notices, business_timezone,
  ${updatedAtWireSql("updated_at")} AS updated_at`;

const READ_STATEMENT = `SELECT ${WIRE_COLUMNS} FROM app.events ORDER BY app.events.id LIMIT 2`;
const REPLAY_STATEMENT = `SELECT ${WIRE_COLUMNS} FROM app.events WHERE public_ref = $1::uuid`;
const lockStatement = (matched: string) =>
  `SELECT app.events.id::text AS row_id, ${WIRE_COLUMNS}${matched}
     FROM app.events ORDER BY app.events.id LIMIT 2 FOR UPDATE`;
const LOCK_STATEMENT = lockStatement("");
const LOCK_AND_MATCH_STATEMENT = lockStatement(
  `, ${expectedUpdatedAtMatchSql("updated_at", 1)} AS matched`,
);

// `$1` is the row id; each field then takes two parameters: "the request holds it" and its value.
const nextValue = (field: EventField, index: number): string => {
  const type = field === "starts_at" || field === "ends_at" ? "timestamptz" : "text";
  return `CASE WHEN $${2 + index * 2}::boolean THEN $${3 + index * 2}::${type} ELSE ${field} END`;
};
const nextOf = (field: EventField): string => nextValue(field, FIELDS.indexOf(field));
// The period and the changed fields, compared by the database (times as timestamptz, "" is not NULL).
const COMPARE_STATEMENT = `
  SELECT COALESCE((${nextOf("starts_at")}) >= (${nextOf("ends_at")}), false) AS period_violation,
    ${FIELDS.map((field) => `(${nextOf(field)}) IS DISTINCT FROM ${field} AS ${field}`).join(", ")}
  FROM app.events WHERE id = $1::bigint`;
// A field the request does not hold keeps the column itself, so a stored microsecond is not rounded away.
const UPDATE_STATEMENT = `
  UPDATE app.events SET ${FIELDS.map((field) => `${field} = ${nextOf(field)}`).join(", ")},
    updated_at = ${advanceUpdatedAtSql()}
  WHERE id = $1::bigint
  RETURNING ${WIRE_COLUMNS}`;

function eventOf(row: AdminEventRow): AdminEventRow {
  return {
    event_ref: row.event_ref,
    name: row.name,
    summary: row.summary,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    venue_name: row.venue_name,
    venue_details: row.venue_details,
    access_information: row.access_information,
    participant_notices: row.participant_notices,
    business_timezone: row.business_timezone,
    updated_at: row.updated_at,
  };
}

const requireUuid = (value: unknown, field: string): void => {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RangeError(`${field} must be a lowercase UUID`);
};
const requireDigest = (value: unknown, field: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new RangeError(`${field} must be 32 bytes`);
};

function checkUpdate(input: EventUpdateInput): void {
  requireUuid(input.actorProfileRef, "actorProfileRef");
  requireUuid(input.audit.requestId, "requestId");
  requireUuid(input.audit.operationExecutionId, "operationExecutionId");
  requireUuid(input.claim.principalProfileRef, "principalProfileRef");
  requireDigest(input.claim.keyDigest, "keyDigest");
  requireDigest(input.claim.requestDigest, "requestDigest");
  if (input.claim.operationId !== OPERATION_ID)
    throw new RangeError("operationId is not the Operation's");
  if (input.claim.principalProfileRef !== input.actorProfileRef)
    throw new RangeError("the claim's Principal is not the Actor");
  const entries = Object.entries(input.changes);
  if (
    entries.length === 0 ||
    !entries.every(
      ([field, value]) =>
        (FIELDS as readonly string[]).includes(field) &&
        (value === null || typeof value === "string"),
    )
  )
    throw new RangeError("changes must hold edit fields only");
  if (input.expectedUpdatedAt !== undefined && typeof input.expectedUpdatedAt !== "string")
    throw new RangeError("expectedUpdatedAt must be a string");
  if (typeof input.acceptsDetail !== "function")
    throw new RangeError("acceptsDetail must be a function");
}

async function back(client: PoolClient): Promise<void> {
  await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
}

/** The commit-preceding check: a detail the response schema refuses leaves nothing behind. */
async function answer(
  client: PoolClient,
  input: EventUpdateInput,
  status: "updated" | "unchanged" | "replay",
  event: AdminEventRow,
  write: () => Promise<void> = async () => {},
): Promise<EventUpdateResult> {
  if (!input.acceptsDetail(event)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await write();
  return { status, event };
}

async function updateOnce(
  client: PoolClient,
  input: EventUpdateInput,
  audit: AuditFailures,
): Promise<EventUpdateResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    // The Event the first execution named, as it is now; nothing is judged again and nothing is written (API-IDM-006 / 007).
    const ref = claim.result?.refs[0];
    if (claim.result?.type !== RESULT_TYPE || claim.result.refs.length !== 1 || ref === undefined)
      throw new Error("Event record has no result");
    const row = (await client.query<AdminEventRow>(REPLAY_STATEMENT, [ref])).rows[0];
    if (row === undefined) throw new Error("Event vanished");
    return answer(client, input, "replay", eventOf(row));
  }
  const { handle } = claim;

  const expected = input.expectedUpdatedAt;
  const locked = await client.query<AdminEventRow & { row_id: string; matched?: boolean | null }>(
    expected === undefined ? LOCK_STATEMENT : LOCK_AND_MATCH_STATEMENT,
    expected === undefined ? [] : [expectedUpdatedAtParameter(expected)],
  );
  const current = locked.rows[0];
  if (current === undefined || locked.rows.length > 1) {
    await back(client);
    return { status: current === undefined ? "none" : "multiple" };
  }
  // Only `true` is a match: a NULL comparison (year 0000) is a mismatch, not an omitted precondition.
  if (expected !== undefined && current.matched !== true) {
    await back(client);
    return { status: "conflict" };
  }

  const parameters = [
    current.row_id,
    ...FIELDS.flatMap((field) => [
      Object.hasOwn(input.changes, field),
      input.changes[field] ?? null,
    ]),
  ];
  const compared = (
    await client.query<Record<EventField | "period_violation", boolean>>(
      COMPARE_STATEMENT,
      parameters,
    )
  ).rows[0];
  if (compared === undefined) throw new Error("Event vanished");
  if (compared.period_violation) {
    await back(client);
    return { status: "period_violation" };
  }
  const changedFields = FIELDS.filter((field) => compared[field]);

  let event = eventOf(current);
  if (changedFields.length > 0) {
    const updated = await client.query<AdminEventRow>(UPDATE_STATEMENT, parameters);
    const row = updated.rows[0];
    if (row === undefined || updated.rows.length !== 1)
      throw new Error("Event UPDATE matched no row");
    event = eventOf(row);
  }
  const changed = changedFields.length > 0;
  return answer(client, input, changed ? "updated" : "unchanged", event, async () => {
    await recordingAuditFailure(audit, () =>
      insertAuditEvent(client, {
        auditEventType: "PRIVILEGED_OPERATION",
        actorType: "ADMINISTRATOR",
        actorRef: input.actorProfileRef,
        effectiveRole: "ADMINISTRATOR",
        capability: CAPABILITY,
        operationId: OPERATION_ID,
        operationExecutionId: input.audit.operationExecutionId,
        requestId: input.audit.requestId,
        targetType: "PUBLIC_CONTENT",
        targetRef: event.event_ref,
        preconditionResult: "PASSED",
        auditResult: changed ? "COMMITTED" : "NOOP",
        transportIdempotencyFp: null,
        change: EVENT_AUDIT_CHANGE.change({ changedFields }),
      }),
    );
    await setTransportIdempotencyResult(client, handle, {
      type: RESULT_TYPE,
      refs: [event.event_ref],
    });
  });
}

/** The insert's error is thrown again unchanged, so the transaction rolls back as before (SPEC-160 §36.1). */
async function recordingAuditFailure(
  audit: AuditFailures,
  insert: () => Promise<void>,
): Promise<void> {
  try {
    await insert();
  } catch (error) {
    if (typeof error === "object" && error !== null) audit.add(error);
    throw error;
  }
}

/** Whether the error that ended the transaction is one the Audit Event insert threw (transaction() may wrap it as the cause). */
function endedByAuditInsert(audit: AuditFailures, error: unknown): boolean {
  const thrown = error instanceof DatabaseUnavailableError ? error.cause : error;
  return typeof thrown === "object" && thrown !== null && audit.has(thrown);
}

export function createEventRepository(pool: Pool) {
  return {
    /** API-ADM-CNT-001. The single Event; the row is not checked against the response schema here. */
    async readForAdmin(): Promise<AdminEventRead> {
      const startedAt = performance.now();
      let rows: AdminEventRow[];
      try {
        rows = (await pool.query<AdminEventRow>(READ_STATEMENT)).rows;
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: READ_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      const row = rows[0];
      if (row === undefined) return { kind: "none" };
      return rows.length > 1 ? { kind: "multiple" } : { kind: "found", event: eventOf(row) };
    },

    /**
     * API-ADM-CNT-002. A refusal leaves nothing behind; `commit_unknown` is a lost COMMIT answer (the same key settles it),
     * `unavailable` a temporary database failure and `audit_write_failed` an Audit Event that could not be inserted (rolled back);
     * any other failure throws.
     */
    async update(input: EventUpdateInput): Promise<EventUpdateResult> {
      checkUpdate(input);
      const audit: AuditFailures = new WeakSet();
      try {
        const done = await transaction(pool, (client) => updateOnce(client, input, audit), {
          queryName: UPDATE_QUERY,
        });
        return done.status === "committed" ? done.value : { status: "commit_unknown" };
      } catch (error) {
        const temporary = isDatabaseTemporaryFailure(error);
        if (endedByAuditInsert(audit, error))
          return { status: "audit_write_failed", failure: temporary ? "temporary" : "unexpected" };
        if (temporary) return { status: "unavailable" };
        throw error;
      }
    },
  };
}
