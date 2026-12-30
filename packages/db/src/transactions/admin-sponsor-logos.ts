// SPEC-110 §47.1 API-ADM-CNT-017 to 021 (§48.3.13, §12, §51), SPEC-100 §13.4 app.sponsor_logos (DB-SAL-002): the Administrator's
// reads, creation, edit and publication command of the Sponsor Logos. Who may call is decided by the Capability guard before this module is reached, so
// no read has an actor parameter. Each read is ONE autocommit statement (no transaction, no lock, no write). Every Publication State is returned
// (API-ADM-READ-002). The list is the rows of the single Event (zero Events: an empty page; two or more: `multiple_events`, never
// a guess); the detail also reads the number of Events in the same statement: two or more is `multiple_events` and no row is
// chosen (API-ADM-READ-004), otherwise it is found by the Public Reference (zero Events: no row, `not_found`). The order is
// `sort_order ASC, public_ref ASC` and the next page is a keyset after the (sort_order, public_ref) position; `limit + 1` rows
// are read to know `hasMore`, and the `limit + 1`-th row is returned as `lookahead` so that the route judges it too (it is a row
// read from the database, API-ADM-READ-004 item 1). Times are the wire instants (milliseconds, truncated, SPEC-110 §10) only for a finite instant in the
// years 0001-9999; any other stored instant is 'out-of-range', which the route's response schema refuses with a 500
// (API-ADM-READ-004 item 1, DB-TIM-004). The URLs are returned as
// stored; this module does not judge them, the route's response schema does (a stored value it refuses is a 500,
// API-ADM-READ-004). A failure is logged once under the query name, and a temporary one is `unavailable`, never an empty page
// (REL-DB-009). This module has no deletion: a Sponsor Logo is never removed (SPEC-110 §7).
//
// A creation or an edit is one transaction (DB-IDM-002): SAVEPOINT, the replay record claim (before any business row lock), then on
// a first execution the Event count (create) or the Logo's `FOR UPDATE` with the state and the `expected_updated_at` comparison
// (update, DB-TIM-004), the allowed origin, the write, the Audit Event and the record's result (§47.1 "Ordering"). A replay reads
// the Logo the record names and judges nothing again. A refusal rolls back to the SAVEPOINT, so the transaction commits empty (no
// record, no Audit Event, API-IDM-004). `checkImageOrigin` and `acceptsDetail` (the allowlist and the response schema, which this
// package does not know) are given by the caller; the latter is asked before the commit (API-ADM-READ-004 item 3).
//
// The publication command (021) has the same shape. Its first execution judges the locked row against the response schema once,
// right after the lock, so that a stored value inconsistency is never answered as a 409, a 422 or a 503 and is never written
// over; then the transition, `expected_updated_at` and, for PUBLISH only, the stored values (`acceptsPublishedValues`, not
// trimmed) and the allowed origin. A written row is judged again before the commit.

import { performance } from "node:perf_hooks";
import {
  SPONSOR_LOGO_PUBLICATION_ACTIONS,
  type SponsorLogoPublicationAction,
  sponsorLogoPublicationTargetOf,
} from "@off-r39x/domain";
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
  type TransportIdempotencyHandle,
  type TransportIdempotencyResult,
} from "../idempotency-records.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  expectedUpdatedAtParameter,
  timestampWireSql,
} from "../updated-at.ts";

export type SponsorLogoStateValue = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export type SponsorLogoListFilter = { state?: SponsorLogoStateValue | undefined };

export type SponsorLogoListPage = {
  /** Continue after this position; undefined is the first page. */
  after: { sortOrder: number; logoRef: string } | undefined;
  /** 1 to 100. */
  limit: number;
};

export type SponsorLogoRow = {
  logoRef: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
  state: SponsorLogoStateValue;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or null until the Logo was published once. */
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SponsorLogoList =
  | {
      kind: "listed";
      logos: SponsorLogoRow[];
      hasMore: boolean;
      /** The `limit + 1`-th row, read only to know there is more (not part of the page); null when there is none. */
      lookahead: SponsorLogoRow | null;
    }
  | { kind: "unavailable" }
  | { kind: "multiple_events" };

export type SponsorLogoDetail =
  | { kind: "found"; logo: SponsorLogoRow }
  | { kind: "not_found" }
  | { kind: "unavailable" }
  | { kind: "multiple_events" };

export type SponsorLogoTransportClaim = {
  /** The Public Reference of the Actor's Business Profile (lowercase UUID). */
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
};

/** `origin`: the image is not on an allowed origin; `misconfigured`: the allowlist setting is invalid (§47.1). */
export type SponsorLogoImageCheck = "ok" | "origin" | "misconfigured";

/** The edit fields, with the values already validated and trimmed by the caller. */
type SponsorLogoValues = {
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
};

type SponsorLogoMutationInput = {
  claim: SponsorLogoTransportClaim;
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
  checkImageOrigin: (imageUrl: string) => SponsorLogoImageCheck;
  /** Does the detail satisfy the response schema? Asked before the commit. */
  acceptsDetail: (logo: SponsorLogoRow) => boolean;
};

export type SponsorLogoCreateInput = SponsorLogoMutationInput & { values: SponsorLogoValues };

export type SponsorLogoUpdateInput = SponsorLogoMutationInput & {
  logoRef: string;
  /** Only the edit fields the request holds: absence and null differ (`linkUrl: null` clears the link). */
  changes: Partial<SponsorLogoValues>;
  expectedUpdatedAt: string;
};

/**
 * SPEC-160 §36.1 / §42: the Audit Event insert failed, so the whole change rolled back. `temporary` is a temporary database
 * failure; the caller records the Audit persistence failure (OBS-ALT-035).
 */
type SponsorLogoAuditWriteFailure = {
  status: "audit_write_failed";
  failure: "temporary" | "unexpected";
};

export type SponsorLogoCreateResult =
  | { status: "created" | "replay"; logo: SponsorLogoRow }
  | {
      status:
        | "reused"
        | "no_event"
        | "multiple_events"
        | "origin"
        | "misconfigured"
        | "stored_value_invalid"
        | "unavailable"
        | "commit_unknown";
    }
  | SponsorLogoAuditWriteFailure;

export type SponsorLogoUpdateResult =
  | { status: "updated" | "unchanged" | "replay"; logo: SponsorLogoRow }
  | {
      status:
        | "reused"
        | "not_found"
        | "conflict"
        | "origin"
        | "misconfigured"
        | "stored_value_invalid"
        | "unavailable"
        | "commit_unknown";
    }
  | SponsorLogoAuditWriteFailure;

export type SponsorLogoPublicationInput = SponsorLogoMutationInput & {
  logoRef: string;
  action: SponsorLogoPublicationAction;
  expectedUpdatedAt: string;
  /** Are the stored values, not trimmed, ones the Input rules accept? Asked for PUBLISH only. */
  acceptsPublishedValues: (logo: SponsorLogoRow) => boolean;
};

export type SponsorLogoPublicationResult =
  | { status: "changed" | "replay"; logo: SponsorLogoRow }
  | {
      status:
        | "reused"
        | "not_found"
        | "conflict"
        | "not_publishable"
        | "origin"
        | "misconfigured"
        | "stored_value_invalid"
        | "unavailable"
        | "commit_unknown";
    }
  | SponsorLogoAuditWriteFailure;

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

const LIST_QUERY = "sponsor_logos.admin_list";
const DETAIL_QUERY = "sponsor_logos.admin_detail";
const CREATE_QUERY = "sponsor_logos.create";
const UPDATE_QUERY = "sponsor_logos.update";
const OPERATION_CREATE = "API-ADM-CNT-019";
const OPERATION_UPDATE = "API-ADM-CNT-020";
const PUBLICATION_QUERY = "sponsor_logos.publication";
const OPERATION_PUBLICATION = "API-ADM-CNT-021";
const CAPABILITY = "public_content.manage";
const RESULT_TYPE = "SPONSOR_LOGO";
const CREATE_SAVEPOINT = "sponsor_logo_create";
const UPDATE_SAVEPOINT = "sponsor_logo_update";
const PUBLICATION_SAVEPOINT = "sponsor_logo_publication";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SORT_ORDER = 2147483647;

const COLUMNS = `
    e.public_ref::text AS logo_ref, e.display_name AS display_name, e.image_url AS image_url,
    e.link_url AS link_url, e.sort_order AS sort_order, e.state AS state,
    ${timestampWireSql("e.published_at")} AS published_at,
    ${timestampWireSql("e.created_at")} AS created_at,
    ${timestampWireSql("e.updated_at")} AS updated_at`;

// `cnt` is always exactly one row: the number of Events seen (0, 1, or 2 meaning "2 or more") and the Event's id when there is one.
// With 0 or 2 or more Events no Logo is selected.
const LIST_STATEMENT = `
  WITH ev AS (SELECT id FROM app.events ORDER BY id LIMIT 2),
  cnt AS (SELECT count(*)::int AS event_count, min(id) AS event_id FROM ev),
  pub AS (
    SELECT ${COLUMNS}, e.public_ref AS sort_ref
    FROM app.sponsor_logos e
    WHERE (SELECT event_count FROM cnt) = 1 AND e.event_id = (SELECT event_id FROM cnt)
      AND ($1::text IS NULL OR e.state = $1::text)
      AND ($2::int IS NULL OR (e.sort_order, e.public_ref) > ($2::int, $3::uuid))
    ORDER BY e.sort_order ASC, e.public_ref ASC
    LIMIT $4::int
  )
  SELECT cnt.event_count AS event_count, pub.logo_ref AS logo_ref, pub.display_name AS display_name,
    pub.image_url AS image_url, pub.link_url AS link_url, pub.sort_order AS sort_order, pub.state AS state,
    pub.published_at AS published_at, pub.created_at AS created_at, pub.updated_at AS updated_at
  FROM cnt LEFT JOIN pub ON true
  ORDER BY pub.sort_order ASC, pub.sort_ref ASC`;

// Same Event count as the list: with 2 or more Events no Logo is selected. Always exactly one row (`event_count`), the Logo
// columns are null when there is no Logo to return.
const DETAIL_STATEMENT = `
  WITH ev AS (SELECT id FROM app.events ORDER BY id LIMIT 2),
  cnt AS (SELECT count(*)::int AS event_count FROM ev),
  pub AS (
    SELECT ${COLUMNS}
    FROM app.sponsor_logos e
    WHERE (SELECT event_count FROM cnt) < 2 AND e.public_ref = $1::uuid
  )
  SELECT cnt.event_count AS event_count, pub.logo_ref AS logo_ref, pub.display_name AS display_name,
    pub.image_url AS image_url, pub.link_url AS link_url, pub.sort_order AS sort_order, pub.state AS state,
    pub.published_at AS published_at, pub.created_at AS created_at, pub.updated_at AS updated_at
  FROM cnt LEFT JOIN pub ON true`;

const EVENTS_STATEMENT = "SELECT id::text AS id FROM app.events ORDER BY id LIMIT 2";

// public_ref, state (DRAFT), published_at (NULL), created_at and updated_at are the column defaults (DB-TIM-002).
const INSERT_STATEMENT = `
  INSERT INTO app.sponsor_logos AS e (event_id, display_name, image_url, link_url, sort_order)
  VALUES ($1::bigint, $2::text, $3::text, $4::text, $5::int)
  RETURNING ${COLUMNS}`;

// The record names the Logo, so a replay does not look at the Events (§47.1 "Ordering").
const REPLAY_STATEMENT = `SELECT ${COLUMNS} FROM app.sponsor_logos e WHERE e.public_ref = $1::uuid`;

// `$2` is bound to the result of expectedUpdatedAtParameter.
const LOCK_STATEMENT = `
  SELECT e.id::text AS row_id, ${COLUMNS}, ${expectedUpdatedAtMatchSql("e.updated_at", 2)} AS matched
  FROM app.sponsor_logos e WHERE e.public_ref = $1::uuid FOR UPDATE`;

// `$1` row id, `$2` expected_updated_at, `$3` the locked state, then per field "the request holds it" and its value. A field the
// request does not hold keeps the column itself. The WHERE repeats the judgement under the lock (§47.1 "Ordering").
const UPDATE_STATEMENT = `
  UPDATE app.sponsor_logos AS e SET
    display_name = CASE WHEN $4::boolean THEN $5::text ELSE e.display_name END,
    image_url = CASE WHEN $6::boolean THEN $7::text ELSE e.image_url END,
    link_url = CASE WHEN $8::boolean THEN $9::text ELSE e.link_url END,
    sort_order = CASE WHEN $10::boolean THEN $11::int ELSE e.sort_order END,
    updated_at = ${advanceUpdatedAtSql("e.updated_at")}
  WHERE e.id = $1::bigint AND e.state = $3::text AND ${expectedUpdatedAtMatchSql("e.updated_at", 2)}
  RETURNING ${COLUMNS}`;

// `$1` row id, `$2` expected_updated_at, `$3` the locked state, `$4` the target state, `$5` whether published_at is set (PUBLISH
// only; every other action keeps it). The WHERE repeats the judgement under the lock.
const PUBLICATION_STATEMENT = `
  UPDATE app.sponsor_logos AS e SET
    state = $4::text,
    published_at = CASE WHEN $5::boolean THEN transaction_timestamp() ELSE e.published_at END,
    updated_at = ${advanceUpdatedAtSql("e.updated_at")}
  WHERE e.id = $1::bigint AND e.state = $3::text AND ${expectedUpdatedAtMatchSql("e.updated_at", 2)}
  RETURNING ${COLUMNS}`;

/** The edit fields (Audit `changed_fields` name, input name), in the order of the Audit's `changed_fields`. */
const FIELDS = [
  ["display_name", "displayName"],
  ["image_url", "imageUrl"],
  ["link_url", "linkUrl"],
  ["sort_order", "sortOrder"],
] as const;
const FIELD_NAMES = FIELDS.map(([name]) => name);

// SPEC-160 §35: the changed field names only, never a value.
const SPONSOR_LOGO_AUDIT_CHANGE = defineAuditChange({
  operationIds: [OPERATION_CREATE, OPERATION_UPDATE],
  states: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  fields: FIELD_NAMES,
  summary: {},
});

const SPONSOR_LOGO_PUBLICATION_AUDIT_CHANGE = defineAuditChange({
  operationIds: [OPERATION_PUBLICATION],
  states: ["DRAFT", "PUBLISHED", "ARCHIVED"],
  fields: ["state", "published_at"],
  summary: {},
});

type LogoStatementRow = {
  logo_ref: string;
  display_name: string;
  image_url: string;
  link_url: string | null;
  sort_order: number;
  state: SponsorLogoStateValue;
  published_at: string | null;
  created_at: string;
  updated_at: string;
};
type ListStatementRow = { event_count: number } & {
  [K in keyof LogoStatementRow]: LogoStatementRow[K] | null;
};

function rowOf(row: LogoStatementRow): SponsorLogoRow {
  return {
    logoRef: row.logo_ref,
    displayName: row.display_name,
    imageUrl: row.image_url,
    linkUrl: row.link_url,
    sortOrder: row.sort_order,
    state: row.state,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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

const isFieldValue: Record<keyof SponsorLogoValues, (value: unknown) => boolean> = {
  displayName: (value) => typeof value === "string",
  imageUrl: (value) => typeof value === "string",
  linkUrl: (value) => value === null || typeof value === "string",
  sortOrder: (value) =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SORT_ORDER,
};

function checkMutation(input: SponsorLogoMutationInput, operationId: string): void {
  requireUuid(input.actorProfileRef, "actorProfileRef");
  requireUuid(input.audit.requestId, "requestId");
  requireUuid(input.audit.operationExecutionId, "operationExecutionId");
  requireUuid(input.claim.principalProfileRef, "principalProfileRef");
  requireDigest(input.claim.keyDigest, "keyDigest");
  requireDigest(input.claim.requestDigest, "requestDigest");
  if (input.claim.operationId !== operationId)
    throw new RangeError("operationId is not the Operation's");
  if (input.claim.principalProfileRef !== input.actorProfileRef)
    throw new RangeError("the claim's Principal is not the Actor");
  if (typeof input.checkImageOrigin !== "function")
    throw new RangeError("checkImageOrigin must be a function");
  if (typeof input.acceptsDetail !== "function")
    throw new RangeError("acceptsDetail must be a function");
}

function checkCreate(input: SponsorLogoCreateInput): void {
  checkMutation(input, OPERATION_CREATE);
  if (!FIELDS.every(([, key]) => isFieldValue[key](input.values[key])))
    throw new RangeError("values must hold every edit field");
}

function checkPublication(input: SponsorLogoPublicationInput): void {
  checkMutation(input, OPERATION_PUBLICATION);
  requireUuid(input.logoRef, "logoRef");
  if (!SPONSOR_LOGO_PUBLICATION_ACTIONS.includes(input.action))
    throw new RangeError("action is not a publication action");
  if (typeof input.expectedUpdatedAt !== "string")
    throw new RangeError("expectedUpdatedAt must be a string");
  if (typeof input.acceptsPublishedValues !== "function")
    throw new RangeError("acceptsPublishedValues must be a function");
}

function checkUpdate(input: SponsorLogoUpdateInput): void {
  checkMutation(input, OPERATION_UPDATE);
  requireUuid(input.logoRef, "logoRef");
  const entries = Object.entries(input.changes);
  if (
    entries.length === 0 ||
    !entries.every(
      ([key, value]) =>
        Object.hasOwn(isFieldValue, key) && isFieldValue[key as keyof SponsorLogoValues](value),
    )
  )
    throw new RangeError("changes must hold edit fields only");
  if (typeof input.expectedUpdatedAt !== "string")
    throw new RangeError("expectedUpdatedAt must be a string");
}

async function back(client: PoolClient, savepoint: string): Promise<void> {
  await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
}

/** The commit-preceding check: a detail the response schema refuses leaves nothing behind. */
async function answer<Status extends "created" | "updated" | "unchanged" | "changed" | "replay">(
  client: PoolClient,
  savepoint: string,
  input: SponsorLogoMutationInput,
  status: Status,
  logo: SponsorLogoRow,
  write: () => Promise<void> = async () => {},
): Promise<{ status: Status; logo: SponsorLogoRow } | { status: "stored_value_invalid" }> {
  if (!input.acceptsDetail(logo)) {
    await back(client, savepoint);
    return { status: "stored_value_invalid" };
  }
  await write();
  return { status, logo };
}

/** The Logo the first execution named, as it is now; nothing is judged again and nothing is written (API-IDM-006 / 007). */
async function replayedLogo(
  client: PoolClient,
  result: TransportIdempotencyResult | null,
): Promise<SponsorLogoRow> {
  const ref = result?.refs[0];
  if (result?.type !== RESULT_TYPE || result.refs.length !== 1 || ref === undefined)
    throw new Error("Sponsor Logo record has no result");
  const row = (await client.query<LogoStatementRow>(REPLAY_STATEMENT, [ref])).rows[0];
  if (row === undefined) throw new Error("Sponsor Logo vanished");
  return rowOf(row);
}

/** The Audit Event and the record's result of a change or a NOOP. */
async function record<Operation extends string>(
  client: PoolClient,
  input: SponsorLogoMutationInput,
  audit: AuditFailures,
  handle: TransportIdempotencyHandle,
  event: {
    operationId: Operation;
    logoRef: string;
    change: AuditChange<Operation>;
    result: "COMMITTED" | "NOOP";
  },
): Promise<void> {
  await recordingAuditFailure(audit, () =>
    insertAuditEvent(client, {
      auditEventType: "PRIVILEGED_OPERATION",
      actorType: "ADMINISTRATOR",
      actorRef: input.actorProfileRef,
      effectiveRole: "ADMINISTRATOR",
      capability: CAPABILITY,
      operationId: event.operationId,
      operationExecutionId: input.audit.operationExecutionId,
      requestId: input.audit.requestId,
      targetType: "PUBLIC_CONTENT",
      targetRef: event.logoRef,
      preconditionResult: "PASSED",
      auditResult: event.result,
      transportIdempotencyFp: null,
      change: event.change,
    }),
  );
  await setTransportIdempotencyResult(client, handle, {
    type: RESULT_TYPE,
    refs: [event.logoRef],
  });
}

async function createOnce(
  client: PoolClient,
  input: SponsorLogoCreateInput,
  audit: AuditFailures,
): Promise<SponsorLogoCreateResult> {
  await client.query(`SAVEPOINT ${CREATE_SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client, CREATE_SAVEPOINT);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    const logo = await replayedLogo(client, claim.result);
    return answer(client, CREATE_SAVEPOINT, input, "replay", logo);
  }
  const { handle } = claim;

  const events = (await client.query<{ id: string }>(EVENTS_STATEMENT)).rows;
  const eventId = events[0]?.id;
  if (eventId === undefined || events.length > 1) {
    await back(client, CREATE_SAVEPOINT);
    return { status: eventId === undefined ? "no_event" : "multiple_events" };
  }
  const { values } = input;
  const check = input.checkImageOrigin(values.imageUrl);
  if (check !== "ok") {
    await back(client, CREATE_SAVEPOINT);
    return { status: check };
  }
  const inserted = await client.query<LogoStatementRow>(INSERT_STATEMENT, [
    eventId,
    values.displayName,
    values.imageUrl,
    values.linkUrl,
    values.sortOrder,
  ]);
  const row = inserted.rows[0];
  if (row === undefined || inserted.rows.length !== 1)
    throw new Error("Sponsor Logo INSERT returned no row");
  const logo = rowOf(row);
  return answer(client, CREATE_SAVEPOINT, input, "created", logo, () =>
    record(client, input, audit, handle, {
      operationId: OPERATION_CREATE,
      logoRef: logo.logoRef,
      change: SPONSOR_LOGO_AUDIT_CHANGE.change({
        beforeState: null,
        afterState: logo.state,
        changedFields: FIELD_NAMES,
      }),
      result: "COMMITTED",
    }),
  );
}

async function updateOnce(
  client: PoolClient,
  input: SponsorLogoUpdateInput,
  audit: AuditFailures,
): Promise<SponsorLogoUpdateResult> {
  await client.query(`SAVEPOINT ${UPDATE_SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client, UPDATE_SAVEPOINT);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    const logo = await replayedLogo(client, claim.result);
    return answer(client, UPDATE_SAVEPOINT, input, "replay", logo);
  }
  const { handle } = claim;

  const expected = expectedUpdatedAtParameter(input.expectedUpdatedAt);
  const current = (
    await client.query<LogoStatementRow & { row_id: string; matched: boolean | null }>(
      LOCK_STATEMENT,
      [input.logoRef, expected],
    )
  ).rows[0];
  if (current === undefined) {
    await back(client, UPDATE_SAVEPOINT);
    return { status: "not_found" };
  }
  // Only `true` is a match: a NULL comparison (year 0000) is a mismatch.
  if (current.state === "ARCHIVED" || current.matched !== true) {
    await back(client, UPDATE_SAVEPOINT);
    // API-ADM-READ-004 1: a locked row the response schema refuses (an updated_at of infinity or past year 9999, which no
    // expected_updated_at can match) is a stored value inconsistency, never a 409. A row that passes is checked once, after
    // the write (answer()).
    return { status: input.acceptsDetail(rowOf(current)) ? "conflict" : "stored_value_invalid" };
  }
  const { changes } = input;
  // An image_url in the request is checked even when it equals the stored one (§47.1 "Ordering").
  if (changes.imageUrl !== undefined) {
    const check = input.checkImageOrigin(changes.imageUrl);
    if (check !== "ok") {
      await back(client, UPDATE_SAVEPOINT);
      return { status: check };
    }
  }
  const before = rowOf(current);
  const changedFields = FIELDS.filter(
    ([, key]) => Object.hasOwn(changes, key) && changes[key] !== before[key],
  ).map(([name]) => name);

  let logo = before;
  if (changedFields.length > 0) {
    const updated = await client.query<LogoStatementRow>(UPDATE_STATEMENT, [
      current.row_id,
      expected,
      before.state,
      ...FIELDS.flatMap(([, key]) => [Object.hasOwn(changes, key), changes[key] ?? null]),
    ]);
    const row = updated.rows[0];
    if (row === undefined || updated.rows.length !== 1)
      throw new Error("Sponsor Logo UPDATE matched no row");
    logo = rowOf(row);
  }
  const changed = changedFields.length > 0;
  return answer(client, UPDATE_SAVEPOINT, input, changed ? "updated" : "unchanged", logo, () =>
    record(client, input, audit, handle, {
      operationId: OPERATION_UPDATE,
      logoRef: logo.logoRef,
      change: SPONSOR_LOGO_AUDIT_CHANGE.change({
        beforeState: before.state,
        afterState: logo.state,
        changedFields,
      }),
      result: changed ? "COMMITTED" : "NOOP",
    }),
  );
}

async function publicationOnce(
  client: PoolClient,
  input: SponsorLogoPublicationInput,
  audit: AuditFailures,
): Promise<SponsorLogoPublicationResult> {
  await client.query(`SAVEPOINT ${PUBLICATION_SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client, PUBLICATION_SAVEPOINT);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    const logo = await replayedLogo(client, claim.result);
    return answer(client, PUBLICATION_SAVEPOINT, input, "replay", logo);
  }
  const { handle } = claim;

  const expected = expectedUpdatedAtParameter(input.expectedUpdatedAt);
  const current = (
    await client.query<LogoStatementRow & { row_id: string; matched: boolean | null }>(
      LOCK_STATEMENT,
      [input.logoRef, expected],
    )
  ).rows[0];
  if (current === undefined) {
    await back(client, PUBLICATION_SAVEPOINT);
    return { status: "not_found" };
  }
  const refuse = async <Status extends string>(status: Status): Promise<{ status: Status }> => {
    await back(client, PUBLICATION_SAVEPOINT);
    return { status };
  };
  const before = rowOf(current);
  // API-ADM-READ-004 1 and 3: the locked row is judged before any refusal or write.
  if (!input.acceptsDetail(before)) return refuse("stored_value_invalid");
  const target = sponsorLogoPublicationTargetOf(input.action, before.state);
  // Only `true` is a match: a NULL comparison (year 0000) is a mismatch.
  if (target === null || current.matched !== true) return refuse("conflict");
  const publish = input.action === "PUBLISH";
  if (publish) {
    if (!input.acceptsPublishedValues(before)) return refuse("not_publishable");
    const check = input.checkImageOrigin(before.imageUrl);
    if (check !== "ok") return refuse(check);
  }
  const updated = await client.query<LogoStatementRow>(PUBLICATION_STATEMENT, [
    current.row_id,
    expected,
    before.state,
    target,
    publish,
  ]);
  const row = updated.rows[0];
  if (row === undefined || updated.rows.length !== 1)
    throw new Error("Sponsor Logo publication UPDATE matched no row");
  const logo = rowOf(row);
  return answer(client, PUBLICATION_SAVEPOINT, input, "changed", logo, () =>
    record(client, input, audit, handle, {
      operationId: OPERATION_PUBLICATION,
      logoRef: logo.logoRef,
      change: SPONSOR_LOGO_PUBLICATION_AUDIT_CHANGE.change({
        beforeState: before.state,
        afterState: logo.state,
        changedFields: publish ? ["state", "published_at"] : ["state"],
      }),
      result: "COMMITTED",
    }),
  );
}

/** The insert's error is thrown again unchanged, so the transaction rolls back as before (SPEC-160 §36.1). */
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

/** One mutation transaction and the reading of its failure. */
async function mutate<Result>(
  pool: Pool,
  queryName: string,
  work: (client: PoolClient, audit: AuditFailures) => Promise<Result>,
): Promise<Result | { status: "commit_unknown" | "unavailable" } | SponsorLogoAuditWriteFailure> {
  const audit: AuditFailures = { thrown: new WeakSet(), inFlight: false };
  try {
    const done = await transaction(pool, (client) => work(client, audit), { queryName });
    return done.status === "committed" ? done.value : { status: "commit_unknown" };
  } catch (error) {
    const temporary = isDatabaseTemporaryFailure(error);
    if (endedByAuditInsert(audit, error))
      return { status: "audit_write_failed", failure: temporary ? "temporary" : "unexpected" };
    if (temporary) return { status: "unavailable" };
    throw error;
  }
}

export function createSponsorLogoAdminRepository(pool: Pool) {
  return {
    /** API-ADM-CNT-017. One page of Sponsor Logos in every Publication State; reads `limit + 1` rows to know whether there is more. */
    async list(filter: SponsorLogoListFilter, page: SponsorLogoListPage): Promise<SponsorLogoList> {
      if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      if (page.after !== undefined) {
        if (
          !Number.isInteger(page.after.sortOrder) ||
          page.after.sortOrder < 0 ||
          page.after.sortOrder > MAX_SORT_ORDER
        )
          throw new RangeError("after.sortOrder must be an integer from 0 to 2147483647");
        if (!UUID.test(page.after.logoRef)) throw new RangeError("after.logoRef must be a UUID");
      }
      const startedAt = performance.now();
      let rows: ListStatementRow[];
      try {
        rows = (
          await pool.query<ListStatementRow>(LIST_STATEMENT, [
            filter.state ?? null,
            page.after?.sortOrder ?? null,
            page.after?.logoRef ?? null,
            page.limit + 1,
          ])
        ).rows;
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: LIST_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      if ((rows[0]?.event_count ?? 0) >= 2) return { kind: "multiple_events" };
      const logos: SponsorLogoRow[] = [];
      for (const row of rows) if (row.logo_ref !== null) logos.push(rowOf(row as LogoStatementRow));
      return {
        kind: "listed",
        hasMore: logos.length > page.limit,
        logos: logos.slice(0, page.limit),
        lookahead: logos[page.limit] ?? null,
      };
    },

    /** API-ADM-CNT-018. One Sponsor Logo by its Public Reference, whatever its Publication State. */
    async detail(logoRef: string): Promise<SponsorLogoDetail> {
      if (!UUID.test(logoRef)) throw new RangeError("logoRef must be a lowercase UUID");
      const startedAt = performance.now();
      let row: ListStatementRow | undefined;
      try {
        row = (await pool.query<ListStatementRow>(DETAIL_STATEMENT, [logoRef])).rows[0];
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: DETAIL_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      if (row === undefined) return { kind: "not_found" };
      if (row.event_count >= 2) return { kind: "multiple_events" };
      return row.logo_ref === null
        ? { kind: "not_found" }
        : { kind: "found", logo: rowOf(row as LogoStatementRow) };
    },

    /**
     * API-ADM-CNT-019. A new DRAFT of the single Event. A refusal leaves nothing behind; `commit_unknown` is a lost COMMIT
     * answer (the same key settles it), `unavailable` a temporary database failure and `audit_write_failed` an Audit Event
     * that could not be inserted (rolled back); any other failure throws.
     */
    async create(input: SponsorLogoCreateInput): Promise<SponsorLogoCreateResult> {
      checkCreate(input);
      return mutate(pool, CREATE_QUERY, (client, audit) => createOnce(client, input, audit));
    },

    /** API-ADM-CNT-020. An edit of a DRAFT or PUBLISHED Logo; the failures are those of `create`. */
    async update(input: SponsorLogoUpdateInput): Promise<SponsorLogoUpdateResult> {
      checkUpdate(input);
      return mutate(pool, UPDATE_QUERY, (client, audit) => updateOnce(client, input, audit));
    },

    /**
     * API-ADM-CNT-021. One transition of the Publication State, PUBLISH judging the stored values and the allowed origin
     * first; the failures are those of `create`.
     */
    async changePublication(
      input: SponsorLogoPublicationInput,
    ): Promise<SponsorLogoPublicationResult> {
      checkPublication(input);
      return mutate(pool, PUBLICATION_QUERY, (client, audit) =>
        publicationOnce(client, input, audit),
      );
    },
  };
}
