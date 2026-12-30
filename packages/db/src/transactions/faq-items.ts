// SPEC-100 §55, SPEC-110 §46: the reads of the FAQ administration (API-ADM-CNT-003 / 004), database work only. Each read is
// exactly one statement inside transaction(): the Event count and the rows come from the same snapshot, so they are mutually
// consistent, and transaction() retries 40001, 40P01 and 55P03 (SPEC-150 REL-DB-001, REL-DB-011).
// The "current Event" is the only Event there is: with no Event or with two or more, no row is selected.
// The list reads `limit + 1` rows to know `hasMore`, and the `limit + 1`-th row is returned as `lookahead` so that the route
// judges it too (it is a row read from the database, API-ADM-READ-004 item 1).
// Every Publication State is read. The two instants are returned as the wire text the statement makes ('out-of-range' for one the
// wire cannot carry), so the API's response schema sees what is stored (API-ADM-READ-004); nothing is converted or repaired here.
//
// PR-L2-5b-2 adds API-ADM-CNT-005 (create) and API-ADM-CNT-006 (update): one transaction each (DB-IDM-002). SAVEPOINT
// `faq_item_mutation`, the replay record claim (before any business row lock), [create: the single Event] / [update: the
// row's `FOR UPDATE`, then 404, ARCHIVED, `expected_updated_at` (DB-TIM-004), the changed fields], the write, the Audit Event,
// the record's result. A refusal rolls back to the SAVEPOINT, so the transaction commits empty (no record, no Audit Event,
// API-IDM-004). `acceptsDetail` (the response schema, which this package does not know) is asked before the commit on the
// create, update, NOOP and replay paths (API-ADM-READ-004). The update and the replay name their row and do not judge the
// number of Events. Nothing is DELETEd, and create and update change neither `state` nor `published_at`.
//
// PR-L2-5b-3 adds API-ADM-CNT-007 (publish), 008 (archive) and 015 (restore-draft), the only statements that change `state`
// (SPEC-030 §8.2). One transaction each: the same SAVEPOINT and claim, the row's `FOR UPDATE`, 404, the response schema on
// the locked row (so that a stored value inconsistency is neither a NOOP, a 409 nor overwritten), NOOP when the row is
// already in the target state (whatever `expected_updated_at` says), the source state, `expected_updated_at`, the
// transition, the response schema on the written row, the Audit Event, the record's result. Publish sets `published_at` to
// the transaction time every time; archive and restore-draft keep it.
import { publicationSourcesOf } from "@off-r39x/domain";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { type AuditChange, defineAuditChange, insertAuditEvent } from "../audit-events.ts";
import {
  classifyDatabaseError,
  DatabaseUnavailableError,
  isDatabaseTemporaryFailure,
  TransactionDeadlineError,
} from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyClaimInput,
  type TransportIdempotencyHandle,
} from "../idempotency-records.ts";
import { transaction } from "../transaction.ts";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  expectedUpdatedAtParameter,
  timestampWireSql,
  updatedAtWireSql,
} from "../updated-at.ts";

type State = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export type FaqListItemRow = {
  faq_ref: string;
  question: string;
  state: State;
  sort_order: number;
  published_at: string | null;
  updated_at: string;
};
export type FaqDetailRow = FaqListItemRow & { answer: string };

export type FaqList =
  | {
      kind: "listed";
      items: FaqListItemRow[];
      hasMore: boolean;
      /** The `limit + 1`-th row, read only to know there is more (not part of the page); null when there is none. */
      lookahead: FaqListItemRow | null;
    }
  | { kind: "multiple_events" }
  | { kind: "unavailable" };
export type FaqRead =
  | { kind: "found"; faq: FaqDetailRow }
  | { kind: "not_found" }
  | { kind: "multiple_events" }
  | { kind: "unavailable" };

export type FaqListFilter = { state?: State | undefined };
export type FaqListPage = {
  after: { sortOrder: number; faqRef: string } | undefined;
  limit: number;
};

export type FaqItemCreateInput = {
  claim: TransportIdempotencyClaimInput;
  actorProfileRef: string;
  /** The validated (trimmed) values. */
  question: string;
  answer: string;
  audit: { requestId: string; operationExecutionId: string };
  /** Does the detail satisfy the response schema? Asked before the commit. */
  acceptsDetail: (detail: FaqDetailRow) => boolean;
};

export type FaqItemUpdateInput = {
  claim: TransportIdempotencyClaimInput;
  actorProfileRef: string;
  /** Lowercase Public Reference. */
  faqRef: string;
  /** Only the fields the request holds, trimmed. */
  changes: { question?: string; answer?: string; sort_order?: number };
  /** The `expected_updated_at` as received. */
  expectedUpdatedAt: string;
  audit: { requestId: string; operationExecutionId: string };
  acceptsDetail: (detail: FaqDetailRow) => boolean;
};

/**
 * The transaction rolled back because the Audit Event insert failed (SPEC-160 §36.1): `temporary` is a temporary database
 * failure, `unexpected` any other; the caller records the Audit persistence failure (§42, OBS-ALT-035).
 */
type AuditWriteFailed = { status: "audit_write_failed"; failure: "temporary" | "unexpected" };

export type FaqItemCreateResult =
  | { status: "created" | "replay"; faq: FaqDetailRow }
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

export type FaqItemUpdateResult =
  | { status: "updated" | "unchanged" | "replay"; faq: FaqDetailRow }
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

// `cnt` is always exactly one row: the number of Events seen (2 meaning "2 or more") and the id when there is exactly one.
const EVENT_SCOPE = `WITH ev AS (SELECT id FROM app.events ORDER BY id LIMIT 2),
  cnt AS (SELECT count(*)::int AS event_count, min(id) AS event_id FROM ev)`;
const IN_EVENT = "cnt.event_count = 1 AND f.event_id = cnt.event_id";
const ITEM_COLUMNS = `cnt.event_count, f.public_ref::text AS faq_ref, f.question, f.state, f.sort_order,
  ${timestampWireSql("f.published_at")} AS published_at, ${updatedAtWireSql("f.updated_at")} AS updated_at`;

// The conditions are in the join, so a statement with no matching row still returns the Event count (with a NULL faq_ref).
const LIST_STATEMENT = `${EVENT_SCOPE}
SELECT ${ITEM_COLUMNS}
FROM cnt
LEFT JOIN app.faq_items f ON ${IN_EVENT}
  AND ($1::text IS NULL OR f.state = $1::text)
  AND ($2::int IS NULL OR (f.sort_order, f.public_ref) > ($2::int, $3::uuid))
ORDER BY f.sort_order ASC, f.public_ref ASC
LIMIT $4`;
const READ_STATEMENT = `${EVENT_SCOPE}
SELECT ${ITEM_COLUMNS}, f.answer
FROM cnt
LEFT JOIN app.faq_items f ON ${IN_EVENT} AND f.public_ref = $1::uuid`;

type Joined<Row> = (Row | { faq_ref: null }) & { event_count: number };

export type FaqPublicationCommand = "publish" | "archive" | "restore-draft";

export type FaqItemPublicationInput = {
  claim: TransportIdempotencyClaimInput;
  actorProfileRef: string;
  /** Lowercase Public Reference. */
  faqRef: string;
  command: FaqPublicationCommand;
  /** The `expected_updated_at` as received. */
  expectedUpdatedAt: string;
  audit: { requestId: string; operationExecutionId: string };
  acceptsDetail: (detail: FaqDetailRow) => boolean;
};

export type FaqItemPublicationResult =
  | { status: "transitioned" | "unchanged" | "replay"; faq: FaqDetailRow }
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

// ---- API-ADM-CNT-005 / 006 ---------------------------------------------------------------------

const CREATE_OPERATION_ID = "API-ADM-CNT-005";
const UPDATE_OPERATION_ID = "API-ADM-CNT-006";
/** SPEC-030 §8.2 / SPEC-110 §46: each command's Operation and target; only publish sets `published_at`. */
const PUBLICATION_COMMANDS = {
  publish: { operationId: "API-ADM-CNT-007", target: "PUBLISHED", setsPublishedAt: true },
  archive: { operationId: "API-ADM-CNT-008", target: "ARCHIVED", setsPublishedAt: false },
  "restore-draft": { operationId: "API-ADM-CNT-015", target: "DRAFT", setsPublishedAt: false },
} as const;
const CAPABILITY = "public_content.manage";
const CREATE_QUERY = "faq_items.create";
const UPDATE_QUERY = "faq_items.update";
const PUBLICATION_QUERY = "faq_items.publication";
const SAVEPOINT = "faq_item_mutation";
const RESULT_TYPE = "FAQ_ITEM";
/** In the order of the Audit's `changed_fields`. */
const FIELDS = ["question", "answer", "sort_order"] as const;
/** The fields of a create body (SPEC-110 §46.1 item 10). */
const CREATE_FIELDS = ["question", "answer"] as const;

// OBS-AUD-006, SPEC-160 §35: the changed field names and the states only, never a question or an answer.
const FAQ_AUDIT_CHANGE = defineAuditChange({
  operationIds: [CREATE_OPERATION_ID, UPDATE_OPERATION_ID],
  states: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  fields: FIELDS,
  summary: {},
});

// A spec of its own: a command records no question, answer or sort_order field, and create and update record no state field.
const FAQ_PUBLICATION_AUDIT_CHANGE = defineAuditChange({
  operationIds: [
    PUBLICATION_COMMANDS.publish.operationId,
    PUBLICATION_COMMANDS.archive.operationId,
    PUBLICATION_COMMANDS["restore-draft"].operationId,
  ],
  states: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  fields: ["state", "published_at"],
  summary: {},
});

const DETAIL_COLUMNS = `f.public_ref::text AS faq_ref, f.question, f.answer, f.state, f.sort_order,
  ${timestampWireSql("f.published_at")} AS published_at, ${updatedAtWireSql("f.updated_at")} AS updated_at`;
// `ORDER BY app.events.id`: the number column, not a text rendering of it.
const EVENT_STATEMENT =
  "SELECT id::text AS event_id FROM app.events ORDER BY app.events.id LIMIT 2";
const INSERT_STATEMENT = `
  INSERT INTO app.faq_items AS f (event_id, question, answer, state, sort_order)
  VALUES ($1::bigint, $2::text, $3::text, 'DRAFT', 0)
  RETURNING ${DETAIL_COLUMNS}`;
const REPLAY_STATEMENT = `SELECT ${DETAIL_COLUMNS} FROM app.faq_items f WHERE f.public_ref = $1::uuid`;
const LOCK_STATEMENT = `
  SELECT f.id::text AS row_id, ${DETAIL_COLUMNS},
    ${expectedUpdatedAtMatchSql("f.updated_at", 2)} AS matched
  FROM app.faq_items f
  WHERE f.public_ref = $1::uuid
  FOR UPDATE`;
// `$1` is the row id; a field takes two parameters: "it changes" and its value.
const UPDATE_STATEMENT = `
  UPDATE app.faq_items AS f SET
    question = CASE WHEN $2::boolean THEN $3::text ELSE f.question END,
    answer = CASE WHEN $4::boolean THEN $5::text ELSE f.answer END,
    sort_order = CASE WHEN $6::boolean THEN $7::int ELSE f.sort_order END,
    updated_at = ${advanceUpdatedAtSql("f.updated_at")}
  WHERE f.id = $1::bigint AND f.state IN ('DRAFT','PUBLISHED')
  RETURNING ${DETAIL_COLUMNS}`;

// `$1` is the row id, `$2` the target state, `$3` "published_at is set", `$4` the states the target may be reached from.
const TRANSITION_STATEMENT = `
  UPDATE app.faq_items AS f SET
    state = $2::text,
    published_at = CASE WHEN $3::boolean THEN transaction_timestamp() ELSE f.published_at END,
    updated_at = ${advanceUpdatedAtSql("f.updated_at")}
  WHERE f.id = $1::bigint AND f.state = ANY($4::text[])
  RETURNING ${DETAIL_COLUMNS}`;

// The seven wire keys only: `row_id` and `matched` of the lock stay here (the response schema is strict).
const detailOf = (row: FaqDetailRow): FaqDetailRow => ({
  faq_ref: row.faq_ref,
  question: row.question,
  answer: row.answer,
  state: row.state,
  sort_order: row.sort_order,
  published_at: row.published_at,
  updated_at: row.updated_at,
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
  acceptsDetail: (detail: FaqDetailRow) => boolean,
): Promise<{ status: "replay"; faq: FaqDetailRow } | { status: "stored_value_invalid" }> {
  const ref = result?.refs[0];
  if (result?.type !== RESULT_TYPE || result.refs.length !== 1 || ref === undefined)
    throw new Error("FAQ record has no result");
  const row = (await client.query<FaqDetailRow>(REPLAY_STATEMENT, [ref])).rows[0];
  if (row === undefined) throw new Error("FAQ vanished");
  const faq = detailOf(row);
  if (!acceptsDetail(faq)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  return { status: "replay", faq };
}

type MutationInput = FaqItemCreateInput | FaqItemUpdateInput | FaqItemPublicationInput;

/** The Audit Event, then the record's result, in the business transaction. */
async function recordMutation<const O extends string>(
  client: PoolClient,
  audit: AuditFailures,
  input: MutationInput,
  handle: TransportIdempotencyHandle,
  operationId: O,
  faqRef: string,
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
      targetRef: faqRef,
      preconditionResult: "PASSED",
      auditResult,
      transportIdempotencyFp: null,
      change,
    }),
  );
  await setTransportIdempotencyResult(client, handle, { type: RESULT_TYPE, refs: [faqRef] });
}

async function createOnce(
  client: PoolClient,
  input: FaqItemCreateInput,
  audit: AuditFailures,
): Promise<FaqItemCreateResult> {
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
    await client.query<FaqDetailRow>(INSERT_STATEMENT, [
      event.event_id,
      input.question,
      input.answer,
    ])
  ).rows[0];
  if (row === undefined) throw new Error("FAQ INSERT returned no row");
  const faq = detailOf(row);
  if (!input.acceptsDetail(faq)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await recordMutation(
    client,
    audit,
    input,
    claim.handle,
    CREATE_OPERATION_ID,
    faq.faq_ref,
    "COMMITTED",
    FAQ_AUDIT_CHANGE.change({ afterState: "DRAFT", changedFields: CREATE_FIELDS }),
  );
  return { status: "created", faq };
}

async function updateOnce(
  client: PoolClient,
  input: FaqItemUpdateInput,
  audit: AuditFailures,
): Promise<FaqItemUpdateResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") return replayOf(client, claim.result, input.acceptsDetail);

  const current = (
    await client.query<FaqDetailRow & { row_id: string; matched: boolean | null }>(LOCK_STATEMENT, [
      input.faqRef,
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
  let row: FaqDetailRow = current;
  if (changed) {
    const updated = (
      await client.query<FaqDetailRow>(UPDATE_STATEMENT, [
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
  const faq = detailOf(row);
  if (!input.acceptsDetail(faq)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await recordMutation(
    client,
    audit,
    input,
    claim.handle,
    UPDATE_OPERATION_ID,
    faq.faq_ref,
    changed ? "COMMITTED" : "NOOP",
    FAQ_AUDIT_CHANGE.change({
      beforeState: current.state,
      afterState: faq.state,
      changedFields,
    }),
  );
  return { status: changed ? "updated" : "unchanged", faq };
}

/** The decision order of SPEC-110 §46.1 item 4 on the locked row; only a first request reaches it. */
async function publicationOnce(
  client: PoolClient,
  input: FaqItemPublicationInput,
  audit: AuditFailures,
): Promise<FaqItemPublicationResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") return replayOf(client, claim.result, input.acceptsDetail);

  const current = (
    await client.query<FaqDetailRow & { row_id: string; matched: boolean | null }>(LOCK_STATEMENT, [
      input.faqRef,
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
      locked.faq_ref,
      "NOOP",
      FAQ_PUBLICATION_AUDIT_CHANGE.change({
        beforeState: current.state,
        afterState: current.state,
        changedFields: [],
      }),
    );
    return { status: "unchanged", faq: locked };
  }
  const sources: readonly State[] = publicationSourcesOf(target);
  // Only `true` is a match: a NULL comparison (year 0000) is a mismatch.
  if (!sources.includes(current.state) || current.matched !== true) {
    await back(client);
    return { status: "state_conflict" };
  }
  const row = (
    await client.query<FaqDetailRow>(TRANSITION_STATEMENT, [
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
  const faq = detailOf(row);
  if (!input.acceptsDetail(faq)) {
    await back(client);
    return { status: "stored_value_invalid" };
  }
  await recordMutation(
    client,
    audit,
    input,
    claim.handle,
    operationId,
    faq.faq_ref,
    "COMMITTED",
    FAQ_PUBLICATION_AUDIT_CHANGE.change({
      beforeState: current.state,
      afterState: target,
      changedFields: setsPublishedAt ? ["state", "published_at"] : ["state"],
    }),
  );
  return { status: "transitioned", faq };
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

export function createFaqItemRepository(pool: Pool) {
  // A temporary database failure that remains is `undefined` (the caller answers `unavailable`); anything else is rethrown
  // (500). transaction() writes the database logs.
  async function run<Row extends QueryResultRow>(
    queryName: string,
    statement: string,
    values: unknown[],
  ): Promise<Row[] | undefined> {
    try {
      const done = await transaction(
        pool,
        async (client) => (await client.query<Row>(statement, values)).rows,
        { queryName },
      );
      return done.status === "committed" ? done.value : undefined;
    } catch (error) {
      if (isDatabaseTemporaryFailure(error)) return undefined;
      throw error;
    }
  }

  return {
    /** API-ADM-CNT-003. `sort_order`, then `public_ref`, ascending; reads `limit + 1` rows to know whether there is more. */
    async list(filter: FaqListFilter, page: FaqListPage): Promise<FaqList> {
      if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const rows = await run<Joined<FaqListItemRow>>("faq_items.list", LIST_STATEMENT, [
        filter.state ?? null,
        page.after?.sortOrder ?? null,
        page.after?.faqRef ?? null,
        page.limit + 1,
      ]);
      if (!rows) return { kind: "unavailable" };
      if ((rows[0]?.event_count ?? 0) > 1) return { kind: "multiple_events" };
      const items: FaqListItemRow[] = [];
      for (const row of rows) {
        if (row.faq_ref === null) continue;
        const { event_count: _count, ...item } = row;
        items.push(item);
      }
      return {
        kind: "listed",
        items: items.slice(0, page.limit),
        hasMore: items.length > page.limit,
        lookahead: items[page.limit] ?? null,
      };
    },

    /** API-ADM-CNT-004. */
    async read(faqRef: string): Promise<FaqRead> {
      const rows = await run<Joined<FaqDetailRow>>("faq_items.read", READ_STATEMENT, [faqRef]);
      if (!rows) return { kind: "unavailable" };
      const [row] = rows;
      if (row && row.event_count > 1) return { kind: "multiple_events" };
      if (!row || row.faq_ref === null) return { kind: "not_found" };
      const { event_count: _count, ...faq } = row;
      return { kind: "found", faq };
    },

    /** API-ADM-CNT-005. A DRAFT of the single Event: none is `state_conflict`, two or more are `internal`. */
    async create(input: FaqItemCreateInput): Promise<FaqItemCreateResult> {
      checkMutation(input, CREATE_OPERATION_ID);
      return mutate(pool, CREATE_QUERY, (client, audit) => createOnce(client, input, audit));
    },

    /** API-ADM-CNT-006. `question`, `answer` and `sort_order` only; the state and `published_at` do not change. */
    async update(input: FaqItemUpdateInput): Promise<FaqItemUpdateResult> {
      checkMutation(input, UPDATE_OPERATION_ID);
      return mutate(pool, UPDATE_QUERY, (client, audit) => updateOnce(client, input, audit));
    },

    /** API-ADM-CNT-007 / 008 / 015. */
    async changePublication(input: FaqItemPublicationInput): Promise<FaqItemPublicationResult> {
      if (!Object.hasOwn(PUBLICATION_COMMANDS, input.command))
        throw new RangeError("unknown publication command");
      checkMutation(input, PUBLICATION_COMMANDS[input.command].operationId);
      return mutate(pool, PUBLICATION_QUERY, (client, audit) =>
        publicationOnce(client, input, audit),
      );
    },
  };
}
