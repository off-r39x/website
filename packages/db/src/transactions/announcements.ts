// SPEC-110 §46, §46.1, §48.3.10 (API-ADM-CNT-009 / 010), SPEC-100 app.announcements: the Administrator's list and detail of
// Announcements in every Publication State. ONE autocommit statement per read (no transaction, no lock, no write, no Audit
// Event). Who may read is decided by the Role and Capability guard before this module is reached, so there is no actor
// parameter. Only the Public Reference leaves this module (no internal id).
//
// The Event scope is the single Event (SPEC-110 §46.1 item 9, API-ADM-READ-004 item 2): no Event is an empty list and a
// not-found detail, two or more are `internal` (the route answers 500). It is judged by a CTE of the same statement.
//
// The list order is `published_at DESC NULLS FIRST, public_ref DESC`; the next page is a keyset after the (microsecond
// published_at, public_ref) position, first through the NULL section and then through the dated one, and `limit + 1` rows are
// read to know `hasMore`; the extra one is handed back as `lookahead` because it was read too (API-ADM-READ-004 item 1: the
// route checks it against the response schema). Wire instants are `timestampWireSql` / `updatedAtWireSql` (a value outside years
// 0001-9999 is 'out-of-range', which the response schema refuses). The stored title and body are returned as they are.
//
// PR-L2-5c-2 adds API-ADM-CNT-011 (create) and API-ADM-CNT-012 (update): one transaction each (DB-IDM-002). SAVEPOINT
// `announcement_mutation`, the replay record claim (before any business row lock), [create: the single Event] / [update: the
// row's `FOR UPDATE`, then 404, ARCHIVED, `expected_updated_at` (DB-TIM-004), the changed fields], the write, the Audit Event,
// the record's result. A refusal rolls back to the SAVEPOINT, so the transaction commits empty (no record, no Audit Event,
// API-IDM-004). `acceptsDetail` (the response schema, which this package does not know) is asked before the commit on the
// create, update, NOOP and replay paths (API-ADM-READ-004). The update and the replay name their row and do not judge the
// number of Events. Nothing is DELETEd, and create and update change neither `state` nor `published_at`.
//
// PR-L2-5c-3 adds API-ADM-CNT-013 (publish), 014 (archive) and 016 (restore-draft), the only statements that change `state`
// (SPEC-030 §8.2). One transaction each: the same SAVEPOINT and claim, the row's `FOR UPDATE`, 404, the response schema on
// the locked row (so that a stored value inconsistency is neither a NOOP, a 409 nor overwritten), NOOP when the row is
// already in the target state (whatever `expected_updated_at` says), the source state, `expected_updated_at`, the
// transition, the response schema on the written row, the Audit Event, the record's result. Publish sets `published_at` to
// the transaction time every time; archive and restore-draft keep it.

import { performance } from "node:perf_hooks";
import { publicationSourcesOf } from "@off-r39x/domain";
import type { Pool, PoolClient } from "pg";
import { type AuditChange, defineAuditChange, insertAuditEvent } from "../audit-events.ts";
import {
  classifyDatabaseError,
  DatabaseUnavailableError,
  isDatabaseTemporaryFailure,
  TransactionDeadlineError,
  typeDirectQueryFailure,
} from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyClaimInput,
  type TransportIdempotencyHandle,
} from "../idempotency-records.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  expectedUpdatedAtParameter,
  timestampMicrosecondSql,
  timestampWireSql,
  updatedAtWireSql,
} from "../updated-at.ts";

export type AnnouncementStateValue = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export type AnnouncementAdminListInput = {
  state?: AnnouncementStateValue | undefined;
  /** 1 to 100. */
  limit: number;
  /** Continue after this position (`publishedAt` is the microsecond sort key, or null); undefined is the first page. */
  after?: { publishedAt: string | null; announcementRef: string } | undefined;
};

export type AnnouncementAdminListRow = {
  announcementRef: string;
  title: string;
  state: AnnouncementStateValue;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or null when never published. */
  publishedAt: string | null;
  updatedAt: string;
  /** `published_at` as `YYYY-MM-DDTHH:mm:ss.ffffffZ` or null: the position of the next page. */
  sortKey: string | null;
};

export type AnnouncementAdminDetailRow = Omit<AnnouncementAdminListRow, "sortKey"> & {
  body: string;
};

export type AnnouncementAdminList =
  | {
      kind: "listed";
      announcements: AnnouncementAdminListRow[];
      hasMore: boolean;
      /** The `limit + 1`th row, not part of the page; null when the statement returned no more than `limit` rows. */
      lookahead: AnnouncementAdminListRow | null;
    }
  | { kind: "internal" }
  | { kind: "unavailable" };

export type AnnouncementAdminDetail =
  | { kind: "found"; announcement: AnnouncementAdminDetailRow }
  | { kind: "not_found" }
  | { kind: "internal" }
  | { kind: "unavailable" };

export type AnnouncementAdminCreateInput = {
  claim: TransportIdempotencyClaimInput;
  actorProfileRef: string;
  /** The validated (trimmed) values. */
  title: string;
  body: string;
  audit: { requestId: string; operationExecutionId: string };
  /** Does the detail satisfy the response schema? Asked before the commit. */
  acceptsDetail: (detail: AnnouncementAdminDetailRow) => boolean;
};

export type AnnouncementAdminUpdateInput = {
  claim: TransportIdempotencyClaimInput;
  actorProfileRef: string;
  /** Lowercase Public Reference. */
  announcementRef: string;
  /** Only the fields the request holds, trimmed. */
  changes: { title?: string; body?: string };
  /** The `expected_updated_at` as received. */
  expectedUpdatedAt: string;
  audit: { requestId: string; operationExecutionId: string };
  acceptsDetail: (detail: AnnouncementAdminDetailRow) => boolean;
};

/**
 * The transaction rolled back because the Audit Event insert failed (SPEC-160 §36.1): `temporary` is a temporary database
 * failure, `unexpected` any other; the caller records the Audit persistence failure (§42, OBS-ALT-035).
 */
type AuditWriteFailed = { status: "audit_write_failed"; failure: "temporary" | "unexpected" };

export type AnnouncementPublicationCommand = "publish" | "archive" | "restore-draft";

export type AnnouncementAdminPublicationInput = {
  claim: TransportIdempotencyClaimInput;
  actorProfileRef: string;
  /** Lowercase Public Reference. */
  announcementRef: string;
  command: AnnouncementPublicationCommand;
  /** The `expected_updated_at` as received. */
  expectedUpdatedAt: string;
  audit: { requestId: string; operationExecutionId: string };
  acceptsDetail: (detail: AnnouncementAdminDetailRow) => boolean;
};

export type AnnouncementAdminPublicationResult =
  | { status: "transitioned" | "unchanged" | "replay"; announcement: AnnouncementAdminDetailRow }
  | {
      status:
        | "reused"
        | "not_found"
        | "state_conflict"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | AuditWriteFailed;

export type AnnouncementAdminCreateResult =
  | { status: "created" | "replay"; announcement: AnnouncementAdminDetailRow }
  | {
      status:
        | "reused"
        | "state_conflict"
        | "internal"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | AuditWriteFailed;

export type AnnouncementAdminUpdateResult =
  | { status: "updated" | "unchanged" | "replay"; announcement: AnnouncementAdminDetailRow }
  | {
      status:
        | "reused"
        | "not_found"
        | "state_conflict"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | AuditWriteFailed;

const LIST_QUERY = "announcements.list";
const DETAIL_QUERY = "announcements.detail";

// `cnt` is always exactly one row: the number of Events seen (0, 1, or 2 meaning "2 or more") and the Event's id.
const EVENT_SCOPE = `
  ev AS (SELECT id FROM app.events ORDER BY id LIMIT 2),
  cnt AS (SELECT count(*)::int AS event_count, min(id) AS event_id FROM ev)`;

const WIRE_COLUMNS = `
  a.public_ref::text AS announcement_ref, a.title AS title, a.state AS state,
  ${timestampWireSql("a.published_at")} AS published_at,
  ${updatedAtWireSql("a.updated_at")} AS updated_at`;

// $1 state, $2 / $3 the position (ref, microsecond published_at or null), $4 limit + 1. The sort key keeps the microseconds the
// wire value truncates (timestampMicrosecondSql: 'out-of-range' outside years 0001-9999, which the cursor key schema refuses).
const LIST_STATEMENT = `
  WITH ${EVENT_SCOPE}
  SELECT cnt.event_count, page.announcement_ref, page.title, page.state, page.published_at, page.updated_at, page.sort_key
  FROM cnt
  LEFT JOIN LATERAL (
    SELECT ${WIRE_COLUMNS},
      ${timestampMicrosecondSql("a.published_at")} AS sort_key,
      a.published_at AS sort_at, a.public_ref AS sort_ref
    FROM app.announcements a
    WHERE cnt.event_count = 1 AND a.event_id = cnt.event_id
      AND ($1::text IS NULL OR a.state = $1::text)
      AND ($2::uuid IS NULL
        OR ($3::timestamptz IS NULL
          AND ((a.published_at IS NULL AND a.public_ref < $2::uuid) OR a.published_at IS NOT NULL))
        OR ($3::timestamptz IS NOT NULL
          AND (a.published_at < $3::timestamptz OR (a.published_at = $3::timestamptz AND a.public_ref < $2::uuid))))
    ORDER BY a.published_at DESC NULLS FIRST, a.public_ref DESC
    LIMIT $4::int
  ) page ON true
  ORDER BY page.sort_at DESC NULLS FIRST, page.sort_ref DESC`;

const DETAIL_STATEMENT = `
  WITH ${EVENT_SCOPE}
  SELECT cnt.event_count, ${WIRE_COLUMNS}, a.body AS body
  FROM cnt
  LEFT JOIN app.announcements a
    ON cnt.event_count = 1 AND a.event_id = cnt.event_id AND a.public_ref = $1::uuid`;

type ListStatementRow = {
  event_count: number;
  announcement_ref: string | null;
  title: string;
  state: AnnouncementStateValue;
  published_at: string | null;
  updated_at: string;
  sort_key: string | null;
};
type DetailStatementRow = Omit<ListStatementRow, "sort_key"> & { body: string };

type ItemColumns = Pick<ListStatementRow, "title" | "state" | "published_at" | "updated_at">;
const itemOf = (row: ItemColumns, announcementRef: string) => ({
  announcementRef,
  title: row.title,
  state: row.state,
  publishedAt: row.published_at,
  updatedAt: row.updated_at,
});

// ---- API-ADM-CNT-011 / 012 ---------------------------------------------------------------------

const CREATE_OPERATION_ID = "API-ADM-CNT-011";
const UPDATE_OPERATION_ID = "API-ADM-CNT-012";
/** SPEC-030 §8.2 / SPEC-110 §46: each command's Operation and target; only publish sets `published_at`. */
const PUBLICATION_COMMANDS = {
  publish: { operationId: "API-ADM-CNT-013", target: "PUBLISHED", setsPublishedAt: true },
  archive: { operationId: "API-ADM-CNT-014", target: "ARCHIVED", setsPublishedAt: false },
  "restore-draft": { operationId: "API-ADM-CNT-016", target: "DRAFT", setsPublishedAt: false },
} as const;
const CAPABILITY = "public_content.manage";
const CREATE_QUERY = "announcements.create";
const UPDATE_QUERY = "announcements.update";
const PUBLICATION_QUERY = "announcements.publication";
const SAVEPOINT = "announcement_mutation";
const RESULT_TYPE = "ANNOUNCEMENT";
/** In the order of the Audit's `changed_fields`. */
const FIELDS = ["title", "body"] as const;

// OBS-AUD-006, SPEC-160 §35: the changed field names and the states only, never a title or a body.
const ANNOUNCEMENT_AUDIT_CHANGE = defineAuditChange({
  operationIds: [CREATE_OPERATION_ID, UPDATE_OPERATION_ID],
  states: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  fields: FIELDS,
  summary: {},
});
// A spec of its own: a command records no title or body field, and create and update record no state field.
const ANNOUNCEMENT_PUBLICATION_AUDIT_CHANGE = defineAuditChange({
  operationIds: [
    PUBLICATION_COMMANDS.publish.operationId,
    PUBLICATION_COMMANDS.archive.operationId,
    PUBLICATION_COMMANDS["restore-draft"].operationId,
  ],
  states: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  fields: ["state", "published_at"],
  summary: {},
});

const DETAIL_COLUMNS = `${WIRE_COLUMNS}, a.body AS body`;
// `ORDER BY app.events.id`: the number column, not a text rendering of it.
const EVENT_STATEMENT =
  "SELECT id::text AS event_id FROM app.events ORDER BY app.events.id LIMIT 2";
const INSERT_STATEMENT = `
  INSERT INTO app.announcements AS a (event_id, title, body, state, published_at)
  VALUES ($1::bigint, $2::text, $3::text, 'DRAFT', NULL)
  RETURNING ${DETAIL_COLUMNS}`;
const REPLAY_STATEMENT = `SELECT ${DETAIL_COLUMNS} FROM app.announcements a WHERE a.public_ref = $1::uuid`;
const LOCK_STATEMENT = `
  SELECT a.id::text AS row_id, ${DETAIL_COLUMNS},
    ${expectedUpdatedAtMatchSql("a.updated_at", 2)} AS matched
  FROM app.announcements a
  WHERE a.public_ref = $1::uuid
  FOR UPDATE`;
// `$1` is the row id; a field takes two parameters: "it changes" and its value.
const UPDATE_STATEMENT = `
  UPDATE app.announcements AS a SET
    title = CASE WHEN $2::boolean THEN $3::text ELSE a.title END,
    body = CASE WHEN $4::boolean THEN $5::text ELSE a.body END,
    updated_at = ${advanceUpdatedAtSql("a.updated_at")}
  WHERE a.id = $1::bigint AND a.state IN ('DRAFT','PUBLISHED')
  RETURNING ${DETAIL_COLUMNS}`;
// `$1` is the row id, `$2` the target state, `$3` "published_at is set", `$4` the states the target may be reached from.
const TRANSITION_STATEMENT = `
  UPDATE app.announcements AS a SET
    state = $2::text,
    published_at = CASE WHEN $3::boolean THEN transaction_timestamp() ELSE a.published_at END,
    updated_at = ${advanceUpdatedAtSql("a.updated_at")}
  WHERE a.id = $1::bigint AND a.state = ANY($4::text[])
  RETURNING ${DETAIL_COLUMNS}`;

type MutationRow = Omit<DetailStatementRow, "event_count" | "announcement_ref"> & {
  announcement_ref: string;
};

const detailOf = (row: MutationRow): AnnouncementAdminDetailRow => ({
  ...itemOf(row, row.announcement_ref),
  body: row.body,
});

/**
 * The Audit Event insert over every attempt of transaction(). Only the end of the transaction counts as an Audit persistence
 * failure (SPEC-160 §42): an error the insert threw, or the transaction deadline reached while the insert was in flight (the
 * deadline ends the attempt with its own error, and the insert's own rejection comes later or never). An insert that failed and
 * then succeeded on a retry, or an attempt that failed elsewhere after it, does not count.
 */
type AuditFailures = {
  /** Every error the insert threw. */
  readonly thrown: WeakSet<object>;
  /** The insert of the latest attempt started and has neither succeeded nor failed with an error that starts another attempt. */
  inFlight: boolean;
};

/** The insert's error is thrown again unchanged, so the transaction rolls back (SPEC-160 §36.1). */
async function recordingAuditFailure(
  audit: AuditFailures,
  insert: () => Promise<void>,
): Promise<void> {
  audit.inFlight = true;
  try {
    await insert();
    audit.inFlight = false;
  } catch (error) {
    if (typeof error === "object" && error !== null) audit.thrown.add(error);
    // A retryable error starts another attempt, which may then end before its own insert (a deadline while connecting).
    // Any other rejection ends this attempt, and comes after the deadline when the deadline discarded the connection.
    if (classifyDatabaseError(error).kind === "retryable") audit.inFlight = false;
    throw error;
  }
}

/** Whether the Audit Event insert ended the transaction (transaction() may wrap its error as the cause). */
function endedByAuditInsert(audit: AuditFailures, error: unknown): boolean {
  if (error instanceof TransactionDeadlineError) return audit.inFlight;
  const thrown = error instanceof DatabaseUnavailableError ? error.cause : error;
  return typeof thrown === "object" && thrown !== null && audit.thrown.has(thrown);
}

async function back(client: PoolClient): Promise<void> {
  await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
}

/**
 * The replay (API-IDM-006 / 007): the row the first execution named, as it is now. Nothing is judged again (the number of
 * Events included) and nothing is written; a row the response schema refuses is `stored_value_invalid`.
 */
async function replayOf(
  client: PoolClient,
  result: { type: string; refs: readonly string[] } | null,
  acceptsDetail: (detail: AnnouncementAdminDetailRow) => boolean,
): Promise<
  | { status: "replay"; announcement: AnnouncementAdminDetailRow }
  | { status: "stored_value_invalid" }
> {
  const ref = result?.refs[0];
  if (result?.type !== RESULT_TYPE || result.refs.length !== 1 || ref === undefined)
    throw new Error("Announcement record has no result");
  const row = (await client.query<MutationRow>(REPLAY_STATEMENT, [ref])).rows[0];
  if (row === undefined) throw new Error("Announcement vanished");
  const announcement = detailOf(row);
  if (!acceptsDetail(announcement)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  return { status: "replay", announcement };
}

type MutationInput =
  | AnnouncementAdminCreateInput
  | AnnouncementAdminUpdateInput
  | AnnouncementAdminPublicationInput;

/** The Audit Event, then the record's result, in the business transaction. */
async function recordMutation<const O extends string>(
  client: PoolClient,
  audit: AuditFailures,
  input: MutationInput,
  handle: TransportIdempotencyHandle,
  operationId: O,
  announcementRef: string,
  auditResult: "COMMITTED" | "NOOP",
  change: AuditChange<NoInfer<O>>,
): Promise<void> {
  await recordingAuditFailure(audit, () =>
    insertAuditEvent(client, {
      auditEventType: "PRIVILEGED_OPERATION",
      actorType: "ADMINISTRATOR",
      actorRef: input.actorProfileRef,
      effectiveRole: "ADMINISTRATOR",
      capability: CAPABILITY,
      operationId,
      operationExecutionId: input.audit.operationExecutionId,
      requestId: input.audit.requestId,
      targetType: "PUBLIC_CONTENT",
      targetRef: announcementRef,
      preconditionResult: "PASSED",
      auditResult,
      transportIdempotencyFp: null,
      change,
    }),
  );
  await setTransportIdempotencyResult(client, handle, {
    type: RESULT_TYPE,
    refs: [announcementRef],
  });
}

async function createOnce(
  client: PoolClient,
  input: AnnouncementAdminCreateInput,
  audit: AuditFailures,
): Promise<AnnouncementAdminCreateResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") return replayOf(client, claim.result, input.acceptsDetail);

  const events = (await client.query<{ event_id: string }>(EVENT_STATEMENT)).rows;
  const event = events[0];
  if (event === undefined || events.length > 1) {
    await back(client);
    return { status: event === undefined ? "state_conflict" : "internal" };
  }
  const row = (
    await client.query<MutationRow>(INSERT_STATEMENT, [event.event_id, input.title, input.body])
  ).rows[0];
  if (row === undefined) throw new Error("Announcement INSERT returned no row");
  const announcement = detailOf(row);
  if (!input.acceptsDetail(announcement)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await recordMutation(
    client,
    audit,
    input,
    claim.handle,
    CREATE_OPERATION_ID,
    announcement.announcementRef,
    "COMMITTED",
    ANNOUNCEMENT_AUDIT_CHANGE.change({ afterState: "DRAFT", changedFields: FIELDS }),
  );
  return { status: "created", announcement };
}

async function updateOnce(
  client: PoolClient,
  input: AnnouncementAdminUpdateInput,
  audit: AuditFailures,
): Promise<AnnouncementAdminUpdateResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") return replayOf(client, claim.result, input.acceptsDetail);

  const current = (
    await client.query<MutationRow & { row_id: string; matched: boolean | null }>(LOCK_STATEMENT, [
      input.announcementRef,
      expectedUpdatedAtParameter(input.expectedUpdatedAt),
    ])
  ).rows[0];
  if (current === undefined) {
    await back(client);
    return { status: "not_found" };
  }
  // Only `true` is a match: a NULL comparison (year 0000) is a mismatch.
  if (current.state === "ARCHIVED" || current.matched !== true) {
    await back(client);
    // API-ADM-READ-004 1: a locked row the response schema refuses (an updated_at of infinity or past year 9999, which no
    // expected_updated_at can match) is a stored value inconsistency, never a 409. A row that passes the preconditions is
    // checked once, after the write (3).
    return {
      status: input.acceptsDetail(detailOf(current)) ? "state_conflict" : "stored_value_invalid",
    };
  }
  const changedFields = FIELDS.filter(
    (field) => input.changes[field] !== undefined && input.changes[field] !== current[field],
  );
  const changed = changedFields.length > 0;
  let row: MutationRow = current;
  if (changed) {
    const updated = (
      await client.query<MutationRow>(UPDATE_STATEMENT, [
        current.row_id,
        ...FIELDS.flatMap((field) => [changedFields.includes(field), input.changes[field] ?? null]),
      ])
    ).rows[0];
    // DB-STA-002: the last defence, should the state have changed under the lock.
    if (updated === undefined) {
      await back(client);
      return { status: "state_conflict" };
    }
    row = updated;
  }
  const announcement = detailOf(row);
  if (!input.acceptsDetail(announcement)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await recordMutation(
    client,
    audit,
    input,
    claim.handle,
    UPDATE_OPERATION_ID,
    announcement.announcementRef,
    changed ? "COMMITTED" : "NOOP",
    ANNOUNCEMENT_AUDIT_CHANGE.change({
      beforeState: current.state,
      afterState: announcement.state,
      changedFields,
    }),
  );
  return { status: changed ? "updated" : "unchanged", announcement };
}

/** The decision order of SPEC-110 §46.1 item 4 on the locked row; only a first request reaches it. */
async function publicationOnce(
  client: PoolClient,
  input: AnnouncementAdminPublicationInput,
  audit: AuditFailures,
): Promise<AnnouncementAdminPublicationResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") return replayOf(client, claim.result, input.acceptsDetail);

  const current = (
    await client.query<MutationRow & { row_id: string; matched: boolean | null }>(LOCK_STATEMENT, [
      input.announcementRef,
      expectedUpdatedAtParameter(input.expectedUpdatedAt),
    ])
  ).rows[0];
  if (current === undefined) {
    await back(client);
    return { status: "not_found" };
  }
  // API-ADM-READ-004 1: judged before NOOP, 409 and the transition, which could overwrite the inconsistent value.
  const locked = detailOf(current);
  if (!input.acceptsDetail(locked)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  const { operationId, target, setsPublishedAt } = PUBLICATION_COMMANDS[input.command];
  if (current.state === target) {
    await recordMutation(
      client,
      audit,
      input,
      claim.handle,
      operationId,
      locked.announcementRef,
      "NOOP",
      ANNOUNCEMENT_PUBLICATION_AUDIT_CHANGE.change({
        beforeState: current.state,
        afterState: current.state,
        changedFields: [],
      }),
    );
    return { status: "unchanged", announcement: locked };
  }
  const sources: readonly AnnouncementStateValue[] = publicationSourcesOf(target);
  // Only `true` is a match: a NULL comparison (year 0000) is a mismatch.
  if (!sources.includes(current.state) || current.matched !== true) {
    await back(client);
    return { status: "state_conflict" };
  }
  const row = (
    await client.query<MutationRow>(TRANSITION_STATEMENT, [
      current.row_id,
      target,
      setsPublishedAt,
      [...sources],
    ])
  ).rows[0];
  // DB-STA-002: the last defence, should the state have changed under the lock.
  if (row === undefined) {
    await back(client);
    return { status: "state_conflict" };
  }
  const announcement = detailOf(row);
  if (!input.acceptsDetail(announcement)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await recordMutation(
    client,
    audit,
    input,
    claim.handle,
    operationId,
    announcement.announcementRef,
    "COMMITTED",
    ANNOUNCEMENT_PUBLICATION_AUDIT_CHANGE.change({
      beforeState: current.state,
      afterState: target,
      changedFields: setsPublishedAt ? ["state", "published_at"] : ["state"],
    }),
  );
  return { status: "transitioned", announcement };
}

/** Wiring defects only: the values come from the route's validated request. */
function checkMutation(input: MutationInput, operationId: string): void {
  if (input.claim.operationId !== operationId)
    throw new RangeError("operationId is not the Operation's");
  if (input.claim.principalProfileRef !== input.actorProfileRef)
    throw new RangeError("the claim's Principal is not the Actor");
  if (typeof input.acceptsDetail !== "function")
    throw new RangeError("acceptsDetail must be a function");
}

/**
 * One transaction. `commit_unknown` is a lost COMMIT answer (the same key settles it), `unavailable` a temporary database
 * failure and `audit_write_failed` an Audit Event that could not be inserted (rolled back); any other failure throws.
 */
async function mutate<T>(
  pool: Pool,
  queryName: string,
  operation: (client: PoolClient, audit: AuditFailures) => Promise<T>,
): Promise<T | AuditWriteFailed | { status: "commit_unknown" } | { status: "unavailable" }> {
  const audit: AuditFailures = { thrown: new WeakSet(), inFlight: false };
  try {
    const done = await transaction(pool, (client) => operation(client, audit), { queryName });
    return done.status === "committed" ? done.value : { status: "commit_unknown" };
  } catch (error) {
    const temporary = isDatabaseTemporaryFailure(error);
    if (endedByAuditInsert(audit, error))
      return { status: "audit_write_failed", failure: temporary ? "temporary" : "unexpected" };
    if (temporary) return { status: "unavailable" };
    throw error;
  }
}

export function createAnnouncementAdminRepository(pool: Pool) {
  /** `undefined` when the database is temporarily unavailable (logged once). */
  async function read<Row extends { event_count: number }>(
    queryName: string,
    statement: string,
    values: unknown[],
  ): Promise<Row[] | undefined> {
    const startedAt = performance.now();
    try {
      return (await pool.query<Row>(statement, values)).rows;
    } catch (error) {
      const typed = typeDirectQueryFailure(error);
      logDirectQueryFailure(pool, typed, { queryName, startedAt });
      if (isDatabaseTemporaryFailure(typed)) return undefined;
      throw error;
    }
  }

  return {
    /** API-ADM-CNT-009. */
    async listAnnouncements(input: AnnouncementAdminListInput): Promise<AnnouncementAdminList> {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const rows = await read<ListStatementRow>(LIST_QUERY, LIST_STATEMENT, [
        input.state ?? null,
        input.after?.announcementRef ?? null,
        input.after?.publishedAt ?? null,
        input.limit + 1,
      ]);
      if (rows === undefined) return { kind: "unavailable" };
      if ((rows[0]?.event_count ?? 0) > 1) return { kind: "internal" };
      const found: AnnouncementAdminListRow[] = [];
      for (const row of rows)
        if (row.announcement_ref !== null)
          found.push({ ...itemOf(row, row.announcement_ref), sortKey: row.sort_key });
      return {
        kind: "listed",
        hasMore: found.length > input.limit,
        announcements: found.slice(0, input.limit),
        lookahead: found[input.limit] ?? null,
      };
    },

    /** API-ADM-CNT-010: DRAFT and ARCHIVED are returned too. */
    async getAnnouncement(announcementRef: string): Promise<AnnouncementAdminDetail> {
      const rows = await read<DetailStatementRow>(DETAIL_QUERY, DETAIL_STATEMENT, [
        announcementRef,
      ]);
      if (rows === undefined) return { kind: "unavailable" };
      const row = rows[0];
      if ((row?.event_count ?? 0) > 1) return { kind: "internal" };
      if (row === undefined || row.announcement_ref === null) return { kind: "not_found" };
      return {
        kind: "found",
        announcement: { ...itemOf(row, row.announcement_ref), body: row.body },
      };
    },

    /** API-ADM-CNT-011. A DRAFT of the single Event: none is `state_conflict`, two or more are `internal`. */
    async createAnnouncement(
      input: AnnouncementAdminCreateInput,
    ): Promise<AnnouncementAdminCreateResult> {
      checkMutation(input, CREATE_OPERATION_ID);
      return mutate(pool, CREATE_QUERY, (client, audit) => createOnce(client, input, audit));
    },

    /** API-ADM-CNT-012. Title and body only; the state and `published_at` do not change. */
    async updateAnnouncement(
      input: AnnouncementAdminUpdateInput,
    ): Promise<AnnouncementAdminUpdateResult> {
      checkMutation(input, UPDATE_OPERATION_ID);
      return mutate(pool, UPDATE_QUERY, (client, audit) => updateOnce(client, input, audit));
    },

    /** API-ADM-CNT-013 / 014 / 016. */
    async changeAnnouncementPublication(
      input: AnnouncementAdminPublicationInput,
    ): Promise<AnnouncementAdminPublicationResult> {
      if (!Object.hasOwn(PUBLICATION_COMMANDS, input.command))
        throw new RangeError("unknown publication command");
      checkMutation(input, PUBLICATION_COMMANDS[input.command].operationId);
      return mutate(pool, PUBLICATION_QUERY, (client, audit) =>
        publicationOnce(client, input, audit),
      );
    },
  };
}
