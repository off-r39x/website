// SPEC-110 section 48.1 API-ADM-ENT-SALES-001 / 002 / 003 (UCR-110-028, sections 48.3.11 and 12), SPEC-100 app.entry_ticket_offerings
// (15.1), DB-TIM-004, SPEC-160 sections 35 / 36.1 / 36.3 / 37 (UCR-160-008): the Administrator's list, detail and update of an Entry
// Ticket Offering.
//
// list and read are ONE autocommit statement each (no transaction, no lock, no write); a temporary failure is `unavailable`, never an
// empty page (REL-DB-009). Only Public References, never an Internal ID, leave this module.
//
// update is ONE transaction (DB-IDM-002). Order of work: SAVEPOINT `entry_offering`, the replay record claim (before any business row
// lock), only when the body has a currency the advisory lock of the initial data seed (SPEC-100 DB-SEED-002), the Offering
// `FOR UPDATE` (the only row this transaction locks, SPEC-100 section 47), the freshness of `expected_updated_at`,
// the re-evaluation on the locked row merged with the body (period, capacity, currency, in that order), the other sales settings read
// WITHOUT a row lock (only when the body has a currency), the conditional UPDATE of the changed columns, the Audit Event, the record's
// result. A refusal rolls back to the SAVEPOINT (the transaction commits empty: no record, no Audit Event, API-IDM-004); the denial
// Audit Event is written by `recordDenial` in its own short transaction afterwards (SPEC-160 section 36.3). That COMMIT commits
// nothing, so a lost answer to it (commit_unknown, the deadline during it included) still answers the refusal. A 23514 after the
// re-evaluation is a defect of the judgement: it is thrown (500, rolled back), never turned into a 422 (SPEC-110 section 50); this repository writes no log of its own for it
// (the generic `transaction()` log carries the sqlstate; naming the constraint there is a follow-up). When the Audit Event insert of
// this transaction is what ended it (an error it threw, or the transaction deadline reached while it was in flight), `update` answers
// `audit_write_failed` after the rollback, and the caller logs and counts it once (SPEC-160 sections 36.1 / 42). The body is never
// spread into the statement: the columns come from the table of FIELDS below. On the updated and the NOOP path the row read back is
// asked `respondable` before the COMMIT (a row the response schema refuses: an instant outside years 0001..9999, or another
// inconsistency): a no throws, and the whole transaction rolls back (no write, no record, no Audit Event; API-IDM-004). A stored
// instant outside years 0001..9999 is read as 'out-of-range' (SPEC-110 section 10), and the period is judged on the order of the
// instants, not on that text.

import { performance } from "node:perf_hooks";
import { isCapacityAtLeastReserved, isCurrencyChangeAllowed } from "@off-r39x/domain";
import type { Pool, PoolClient } from "pg";
import { defineAuditChange, insertAuditEvent } from "../audit-events.ts";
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
} from "../idempotency-records.ts";
import { SEED_XACT_LOCK } from "../initial-data/seed-lock.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";
import { timestampMicrosecondSql, timestampWireSql } from "../updated-at.ts";

export type SaleControlStateValue = "ENABLED" | "SUSPENDED";

export type EntryOfferingListFilter = {
  saleControlState?: SaleControlStateValue | undefined;
};
export type EntryOfferingListPage = {
  /** Continue after this position (`createdAt` is the microsecond sort key); undefined is the first page. */
  after: { createdAt: string; offeringRef: string } | undefined;
  /** 1 to 100. */
  limit: number;
};

/** An Offering as the Administrator reads it (the detail of API-ADM-ENT-SALES-002; the list item is a subset). */
export type EntryOfferingAdminRow = {
  offeringRef: string;
  name: string;
  description: string | null;
  /** The decimal text of `unit_amount` (bigint column). */
  unitAmount: string;
  currency: string;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ` (milliseconds, truncated). */
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: SaleControlStateValue;
  salesCapacity: number;
  heldQuantity: number;
  committedQuantity: number;
  purchaseLimit: number;
  checkinOpensAt: string | null;
  checkinClosesAt: string | null;
  /** Milliseconds, UTC: what `expected_updated_at` is compared with after truncation (UCR-110-028). */
  updatedAt: string;
  /** `YYYY-MM-DDTHH:mm:ss.ffffffZ` of `created_at`: the sort key (position) of the list cursor. */
  sortKey: string;
};

export type EntryOfferingList =
  | { kind: "listed"; offerings: EntryOfferingAdminRow[]; hasMore: boolean }
  | { kind: "unavailable" };
export type EntryOfferingRead =
  | { kind: "found"; offering: EntryOfferingAdminRow }
  | { kind: "not_found" }
  | { kind: "unavailable" };

/** The replay record of the Operation is built from digests only (DB-IDM-001). */
export type EntryOfferingTransportClaim = {
  /** The Public Reference of the Actor's Business Profile (lowercase UUID). */
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
};
/** The fields of the body that are present, as the Zod-validated values (name trimmed). Absent fields are absent keys. */
export type EntryOfferingChanges = {
  name?: string;
  description?: string | null;
  /** The JSON integer of the body (0..99,999,999). */
  unitAmount?: number;
  currency?: string;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  salesStartsAt?: string;
  salesEndsAt?: string;
  saleControlState?: SaleControlStateValue;
  salesCapacity?: number;
  purchaseLimit?: number;
  checkinOpensAt?: string | null;
  checkinClosesAt?: string | null;
};
export type EntryOfferingAuditContext = { requestId: string; operationExecutionId: string };
export type EntryOfferingUpdateInput = {
  claim: EntryOfferingTransportClaim;
  /** The Public Reference of the Administrator (the Principal's Business Profile). */
  actorProfileRef: string;
  offeringRef: string;
  changes: EntryOfferingChanges;
  /** `expected_updated_at` as sent (milliseconds, UTC) or undefined. */
  expectedUpdatedAt: string | undefined;
  audit: EntryOfferingAuditContext;
  /**
   * Whether the caller can answer with the row read back after the write. Asked before the COMMIT on the updated and the NOOP path,
   * never for a replay (it commits nothing new).
   */
  respondable: (offering: EntryOfferingAdminRow) => boolean;
};
/** What a refusal in the transaction knows after the lock (UCR-160-008): the counters and the capacity asked for. */
export type EntryOfferingCounters = {
  salesCapacityBefore: number;
  /** The capacity the request asked for, or the current one when the body has no `sales_capacity`. */
  salesCapacityAfter: number;
  heldQuantity: number;
  committedQuantity: number;
};
export type EntryOfferingRule = "period" | "capacity" | "currency";
export type EntryOfferingUpdateResult =
  | { status: "updated" | "noop" | "replay"; offering: EntryOfferingAdminRow }
  | { status: "rule_violation"; rule: EntryOfferingRule; counters: EntryOfferingCounters }
  | { status: "reused" | "not_found" | "stale" | "commit_unknown" | "unavailable" }
  /**
   * SPEC-160 §36.1 / §42: the Audit Event insert failed, so the whole update rolled back. `temporary` is a temporary database
   * failure; the caller records the Audit persistence failure (OBS-ALT-035).
   */
  | { status: "audit_write_failed"; failure: "temporary" | "unexpected" };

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

export type EntryOfferingOperationId =
  | "API-ADM-ENT-SALES-001"
  | "API-ADM-ENT-SALES-002"
  | "API-ADM-ENT-SALES-003";
/** SPEC-160 section 24 safe reason codes of a refusal (UCR-160-008). */
export type EntryOfferingDenialReason =
  | "STATE_CONFLICT"
  | "DOMAIN_RULE_VIOLATION"
  | "CAPABILITY_DENIED";
export type EntryOfferingDenialInput = {
  operationId: EntryOfferingOperationId;
  requestId: string;
  operationExecutionId: string;
  /** A Capability denial: STAFF or AUTHENTICATED_USER; a refusal after the guard: ADMINISTRATOR. */
  actorType: "ADMINISTRATOR" | "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  /** ADMINISTRATOR for a refusal after the guard; null for a Capability denial (no Role was used to authorize). */
  effectiveRole: "ADMINISTRATOR" | null;
  reasonCode: EntryOfferingDenialReason;
  /** The Offering's Public Reference for a 409 / 422; null for a Capability denial (SPEC-160 section 34). */
  targetRef: string | null;
  /** The four safe counters of a capacity 422 only; null otherwise. */
  summary: EntryOfferingCounters | null;
};
export type EntryOfferingDenialResult =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };

// SPEC-160 section 35 (UCR-160-008): changed field names, `sale_control_state` before / after, and the four counters.
// No name, description, price, currency or time VALUE is ever recorded.
const AUDIT_FIELDS = [
  "name",
  "description",
  "unit_amount",
  "currency",
  "sales_starts_at",
  "sales_ends_at",
  "sale_control_state",
  "sales_capacity",
  "purchase_limit",
  "checkin_opens_at",
  "checkin_closes_at",
] as const;
type AuditField = (typeof AUDIT_FIELDS)[number];
// All three Operation IDs: the Capability denial of the list and the detail is written with this module's writer too (no change).
const ENTRY_AUDIT_CHANGE = defineAuditChange({
  operationIds: ["API-ADM-ENT-SALES-001", "API-ADM-ENT-SALES-002", "API-ADM-ENT-SALES-003"],
  states: ["ENABLED", "SUSPENDED"],
  fields: AUDIT_FIELDS,
  summary: {
    sales_capacity_before: { kind: "count" },
    sales_capacity_after: { kind: "count" },
    held_quantity: { kind: "count" },
    committed_quantity: { kind: "count" },
  },
});

const LIST_QUERY = "entry_offerings.admin_list";
const READ_QUERY = "entry_offerings.admin_read";
const UPDATE_QUERY = "entry_offerings.admin_update";
const DENIAL_QUERY = "entry_offerings.denial_audit";
const SAVEPOINT = "entry_offering";
const RESULT_TYPE = "ENTRY_TICKET_OFFERING";
const OPERATION = "API-ADM-ENT-SALES-003";
const CAPABILITY = "entry_sales.manage";
const OUT_OF_RANGE = "out-of-range";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ROW_COLUMNS = `
    o.public_ref::text AS offering_ref, o.name, o.description, o.unit_amount::text AS unit_amount, o.currency,
    ${timestampWireSql("o.sales_starts_at")} AS sales_starts_at,
    ${timestampWireSql("o.sales_ends_at")} AS sales_ends_at,
    o.sale_control_state, o.sales_capacity, o.held_quantity, o.committed_quantity, o.purchase_limit,
    ${timestampWireSql("o.checkin_opens_at")} AS checkin_opens_at,
    ${timestampWireSql("o.checkin_closes_at")} AS checkin_closes_at,
    ${timestampWireSql("o.updated_at")} AS updated_at,
    ${timestampMicrosecondSql("o.created_at")} AS sort_key`;

const LIST_STATEMENT = `
  SELECT ${ROW_COLUMNS}
  FROM app.entry_ticket_offerings o
  WHERE ($1::text IS NULL OR o.sale_control_state = $1::text)
    AND ($2::timestamptz IS NULL OR (o.created_at, o.public_ref) < ($2::timestamptz, $3::uuid))
  ORDER BY o.created_at DESC, o.public_ref DESC
  LIMIT $4::int`;

const READ_STATEMENT = `
  SELECT ${ROW_COLUMNS}
  FROM app.entry_ticket_offerings o
  WHERE o.public_ref = $1::uuid`;

// The one row lock of the transaction. The instants are read at microsecond precision so that "changed" is judged on the stored value.
// An instant outside years 0001..9999 reads as 'out-of-range'; `<column>_before_range` says on which side it is (NULL for NULL).
// Its bound is the lower bound of the range guard of ../updated-at.ts.
const beforeRange = (
  column: "sales_starts_at" | "sales_ends_at" | "checkin_opens_at" | "checkin_closes_at",
) => `(o.${column} < '0001-01-01 00:00:00+00'::timestamptz) AS ${column}_before_range`;

const LOCK_STATEMENT = `
  SELECT o.id::text AS id, o.event_id::text AS event_id, o.name, o.description, o.unit_amount::text AS unit_amount, o.currency,
    ${timestampMicrosecondSql("o.sales_starts_at")} AS sales_starts_at,
    ${timestampMicrosecondSql("o.sales_ends_at")} AS sales_ends_at,
    o.sale_control_state, o.sales_capacity, o.held_quantity, o.committed_quantity, o.purchase_limit,
    ${timestampMicrosecondSql("o.checkin_opens_at")} AS checkin_opens_at,
    ${timestampMicrosecondSql("o.checkin_closes_at")} AS checkin_closes_at,
    ${beforeRange("sales_starts_at")},
    ${beforeRange("sales_ends_at")},
    ${beforeRange("checkin_opens_at")},
    ${beforeRange("checkin_closes_at")},
    (date_trunc('milliseconds', o.updated_at) = $2::timestamptz) AS fresh
  FROM app.entry_ticket_offerings o
  WHERE o.public_ref = $1::uuid
  FOR UPDATE`;

// BR-SAL-009: the other sales settings of the Event, read WITHOUT a row lock (plan G-1: no row lock order beyond the one Offering
// row). The seed's advisory lock, already held here, keeps the initial data seed from inserting between this read and the COMMIT.
const OTHER_CURRENCIES_STATEMENT = `
  SELECT currency FROM app.entry_ticket_offerings WHERE event_id = $1::bigint AND id <> $2::bigint
  UNION
  SELECT currency FROM app.karaoke_sales_configurations WHERE event_id = $1::bigint
  UNION
  SELECT currency FROM app.goods WHERE event_id = $1::bigint`;

type RowStatementRow = {
  offering_ref: string;
  name: string;
  description: string | null;
  unit_amount: string;
  currency: string;
  sales_starts_at: string;
  sales_ends_at: string;
  sale_control_state: SaleControlStateValue;
  sales_capacity: number;
  held_quantity: number;
  committed_quantity: number;
  purchase_limit: number;
  checkin_opens_at: string | null;
  checkin_closes_at: string | null;
  updated_at: string;
  sort_key: string;
};
type LockedRow = {
  id: string;
  event_id: string;
  name: string;
  description: string | null;
  unit_amount: string;
  currency: string;
  sales_starts_at: string;
  sales_ends_at: string;
  sale_control_state: SaleControlStateValue;
  sales_capacity: number;
  held_quantity: number;
  committed_quantity: number;
  purchase_limit: number;
  checkin_opens_at: string | null;
  checkin_closes_at: string | null;
  sales_starts_at_before_range: boolean;
  sales_ends_at_before_range: boolean;
  checkin_opens_at_before_range: boolean | null;
  checkin_closes_at_before_range: boolean | null;
  fresh: boolean | null;
};

function rowOf(row: RowStatementRow): EntryOfferingAdminRow {
  return {
    offeringRef: row.offering_ref,
    name: row.name,
    description: row.description,
    unitAmount: row.unit_amount,
    currency: row.currency,
    salesStartsAt: row.sales_starts_at,
    salesEndsAt: row.sales_ends_at,
    saleControlState: row.sale_control_state,
    salesCapacity: row.sales_capacity,
    heldQuantity: row.held_quantity,
    committedQuantity: row.committed_quantity,
    purchaseLimit: row.purchase_limit,
    checkinOpensAt: row.checkin_opens_at,
    checkinClosesAt: row.checkin_closes_at,
    updatedAt: row.updated_at,
    sortKey: row.sort_key,
  };
}

// ---- the editable columns (SEC-API-013: an allowlist, never the body) ---------------------------------------------------------

type Comparable = string | number | null;
/** `...sssZ` of the body to the stored form `...ssssssZ`, so that an instant compares as text with the locked row's. */
const micro = (instant: string): string => `${instant.slice(0, -1)}000Z`;
const microOrNull = (instant: string | null | undefined): string | null | undefined =>
  instant === undefined || instant === null ? instant : micro(instant);
const micro0 = (instant: string | null): string | null =>
  instant === null ? null : micro(instant);

type FieldSpec = {
  field: AuditField;
  column: string;
  /** The cast of the bound parameter (empty when the column's type is the parameter's). */
  cast: string;
  /** The value the body asks for, normalized like the locked row's; undefined when the body does not have the field. */
  want: (changes: EntryOfferingChanges) => Comparable | undefined;
  /** The current value of the locked row, normalized the same way. */
  have: (row: LockedRow) => Comparable;
};
const FIELDS: readonly FieldSpec[] = [
  { field: "name", column: "name", cast: "", want: (c) => c.name, have: (r) => r.name },
  {
    field: "description",
    column: "description",
    cast: "",
    want: (c) => c.description,
    have: (r) => r.description,
  },
  {
    field: "unit_amount",
    column: "unit_amount",
    cast: "::bigint",
    want: (c) => (c.unitAmount === undefined ? undefined : String(c.unitAmount)),
    have: (r) => r.unit_amount,
  },
  {
    field: "currency",
    column: "currency",
    cast: "",
    want: (c) => c.currency,
    have: (r) => r.currency,
  },
  {
    field: "sales_starts_at",
    column: "sales_starts_at",
    cast: "::timestamptz",
    want: (c) => microOrNull(c.salesStartsAt),
    have: (r) => r.sales_starts_at,
  },
  {
    field: "sales_ends_at",
    column: "sales_ends_at",
    cast: "::timestamptz",
    want: (c) => microOrNull(c.salesEndsAt),
    have: (r) => r.sales_ends_at,
  },
  {
    field: "sale_control_state",
    column: "sale_control_state",
    cast: "",
    want: (c) => c.saleControlState,
    have: (r) => r.sale_control_state,
  },
  {
    field: "sales_capacity",
    column: "sales_capacity",
    cast: "::int",
    want: (c) => c.salesCapacity,
    have: (r) => r.sales_capacity,
  },
  {
    field: "purchase_limit",
    column: "purchase_limit",
    cast: "::int",
    want: (c) => c.purchaseLimit,
    have: (r) => r.purchase_limit,
  },
  {
    field: "checkin_opens_at",
    column: "checkin_opens_at",
    cast: "::timestamptz",
    want: (c) => microOrNull(c.checkinOpensAt),
    have: (r) => r.checkin_opens_at,
  },
  {
    field: "checkin_closes_at",
    column: "checkin_closes_at",
    cast: "::timestamptz",
    want: (c) => microOrNull(c.checkinClosesAt),
    have: (r) => r.checkin_closes_at,
  },
];

// ---- shared pieces ---------------------------------------------------------------------------------------------------------------

const requireUuid = (value: unknown, field: string): void => {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RangeError(`${field} must be a lowercase UUID`);
};
const requireDigest = (value: unknown, field: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new RangeError(`${field} must be 32 bytes`);
};
function checkUpdate(input: EntryOfferingUpdateInput): void {
  requireUuid(input.actorProfileRef, "actorProfileRef");
  requireUuid(input.offeringRef, "offeringRef");
  requireUuid(input.audit.requestId, "requestId");
  requireUuid(input.audit.operationExecutionId, "operationExecutionId");
  requireUuid(input.claim.principalProfileRef, "principalProfileRef");
  requireDigest(input.claim.keyDigest, "keyDigest");
  requireDigest(input.claim.requestDigest, "requestDigest");
  if (input.claim.operationId !== OPERATION)
    throw new RangeError("operationId is not the Operation's");
  if (input.claim.principalProfileRef !== input.actorProfileRef)
    throw new RangeError("the claim's Principal is not the Actor");
  if (typeof input.respondable !== "function")
    throw new RangeError("respondable must be a function");
}

/** A defect of the producer, not an input error and not a database failure (no SQLSTATE): 500, rolled back, never retried. */
class EntryOfferingUnrespondableError extends Error {
  override name = "EntryOfferingUnrespondableError";
  constructor() {
    super("the Entry Offering cannot be answered with");
  }
}

/** The refusals of updateOnce. Each goes back to the SAVEPOINT first, so the COMMIT after it commits nothing (API-IDM-004). */
type EntryOfferingRefusal = Extract<
  EntryOfferingUpdateResult,
  { status: "reused" | "not_found" | "stale" | "rule_violation" }
>;
const isRefusal = (result: EntryOfferingUpdateResult): result is EntryOfferingRefusal =>
  result.status === "reused" ||
  result.status === "not_found" ||
  result.status === "stale" ||
  result.status === "rule_violation";

async function back(client: PoolClient): Promise<void> {
  await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
}

async function readOffering(
  client: PoolClient,
  offeringRef: string,
): Promise<EntryOfferingAdminRow | undefined> {
  const result = await client.query<RowStatementRow>(READ_STATEMENT, [offeringRef]);
  const row = result.rows[0];
  return row === undefined ? undefined : rowOf(row);
}

const countersOf = (row: LockedRow, changes: EntryOfferingChanges): EntryOfferingCounters => ({
  salesCapacityBefore: row.sales_capacity,
  salesCapacityAfter: changes.salesCapacity ?? row.sales_capacity,
  heldQuantity: row.held_quantity,
  committedQuantity: row.committed_quantity,
});

/**
 * Whether `start` is before `end` as instants. An in-range value is fixed-width UTC text, so its text order is the instant order.
 * 'out-of-range' is ranked by its side: "" sorts before and "~" after every such text. Two out-of-range ends can only both come
 * from the locked row (a body value is in range), which holds the CHECK of SPEC-100 section 15.1, so that pair is in order.
 */
function precedes(
  start: string,
  startBeforeRange: boolean | null,
  end: string,
  endBeforeRange: boolean | null,
): boolean {
  if (start === OUT_OF_RANGE && end === OUT_OF_RANGE) return true;
  const rank = (value: string, before: boolean | null) =>
    value !== OUT_OF_RANGE ? value : before ? "" : "~";
  return rank(start, startBeforeRange) < rank(end, endBeforeRange);
}

async function updateOnce(
  client: PoolClient,
  input: EntryOfferingUpdateInput,
  audit: AuditFailures,
): Promise<EntryOfferingUpdateResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  // DB-IDM-002: the replay record is claimed before any business row is locked.
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    // The recorded outcome shows the Offering as it is now; nothing is decided again and no Audit Event is written (D-9).
    const ref = claim.result?.refs[0];
    if (
      claim.result === null ||
      claim.result.type !== RESULT_TYPE ||
      claim.result.refs.length !== 1 ||
      ref === undefined
    )
      throw new Error("Entry Offering record has no result");
    const current = await readOffering(client, ref);
    if (current === undefined) throw new Error("Entry Offering vanished");
    return { status: "replay", offering: current };
  }
  const handle: TransportIdempotencyHandle = claim.handle;

  // SPEC-110 section 48.1 API-ADM-ENT-SALES-003 Currency (UCR-110-028 requirement 7), SPEC-100 DB-SEED-002: a change with a
  // currency is serialized with the initial data seed by the seed's advisory lock, so that the sales settings it inserts are seen
  // by the judgement below. Taken only when the body has a currency, and after the claim (a replay never takes it).
  // Lock order: advisory lock, then the Offering row. The seed takes the advisory lock and locks no row, so there is no cycle.
  if (input.changes.currency !== undefined) await client.query(SEED_XACT_LOCK);

  // The only row lock of the transaction.
  const locked = (
    await client.query<LockedRow>(LOCK_STATEMENT, [
      input.offeringRef,
      input.expectedUpdatedAt ?? null,
    ])
  ).rows[0];
  if (locked === undefined) {
    await back(client);
    return { status: "not_found" };
  }
  if (input.expectedUpdatedAt !== undefined && locked.fresh !== true) {
    await back(client);
    return { status: "stale" };
  }
  const { changes } = input;
  const violation = (rule: EntryOfferingRule): EntryOfferingUpdateResult => ({
    status: "rule_violation",
    rule,
    counters: countersOf(locked, changes),
  });

  // The judgement on the locked row merged with the body: the period, then the capacity, then the currency.
  const salesStart =
    changes.salesStartsAt === undefined ? locked.sales_starts_at : micro(changes.salesStartsAt);
  const salesEnd =
    changes.salesEndsAt === undefined ? locked.sales_ends_at : micro(changes.salesEndsAt);
  const checkinOpen =
    changes.checkinOpensAt === undefined ? locked.checkin_opens_at : micro0(changes.checkinOpensAt);
  const checkinClose =
    changes.checkinClosesAt === undefined
      ? locked.checkin_closes_at
      : micro0(changes.checkinClosesAt);
  // The check-in window is compared only when both ends are set (SPEC-100 section 15.1 ck_entry_ticket_offerings_checkin_window).
  if (
    !precedes(
      salesStart,
      locked.sales_starts_at_before_range,
      salesEnd,
      locked.sales_ends_at_before_range,
    ) ||
    (checkinOpen !== null &&
      checkinClose !== null &&
      !precedes(
        checkinOpen,
        locked.checkin_opens_at_before_range,
        checkinClose,
        locked.checkin_closes_at_before_range,
      ))
  ) {
    await back(client);
    return violation("period");
  }
  if (
    changes.salesCapacity !== undefined &&
    !isCapacityAtLeastReserved(
      changes.salesCapacity,
      locked.held_quantity,
      locked.committed_quantity,
    )
  ) {
    await back(client);
    return violation("capacity");
  }
  if (changes.currency !== undefined) {
    const others = await client.query<{ currency: string }>(OTHER_CURRENCIES_STATEMENT, [
      locked.event_id,
      locked.id,
    ]);
    if (
      !isCurrencyChangeAllowed(
        changes.currency,
        others.rows.map((row) => row.currency),
      )
    ) {
      await back(client);
      return violation("currency");
    }
  }

  // The fields that really change (a field sent with its current value is not one).
  const assigned: { spec: FieldSpec; value: Comparable }[] = [];
  for (const spec of FIELDS) {
    const wanted = spec.want(changes);
    if (wanted !== undefined && wanted !== spec.have(locked))
      assigned.push({ spec, value: wanted });
  }
  const counters = countersOf(locked, changes);
  const summary = {
    sales_capacity_before: counters.salesCapacityBefore,
    sales_capacity_after: counters.salesCapacityAfter,
    held_quantity: counters.heldQuantity,
    committed_quantity: counters.committedQuantity,
  };
  const audited = (
    result: "COMMITTED" | "NOOP",
    afterState: SaleControlStateValue,
    changedFields: readonly AuditField[],
  ) =>
    recordingAuditFailure(audit, () =>
      insertAuditEvent(client, {
        auditEventType: "PRIVILEGED_OPERATION",
        actorType: "ADMINISTRATOR",
        actorRef: input.actorProfileRef,
        effectiveRole: "ADMINISTRATOR",
        capability: CAPABILITY,
        operationId: OPERATION,
        operationExecutionId: input.audit.operationExecutionId,
        requestId: input.audit.requestId,
        targetType: "ENTRY_TICKET_OFFERING",
        targetRef: input.offeringRef,
        preconditionResult: "PASSED",
        auditResult: result,
        transportIdempotencyFp: null,
        change: ENTRY_AUDIT_CHANGE.change({
          beforeState: locked.sale_control_state,
          afterState,
          changedFields,
          summary,
        }),
      }),
    );

  if (assigned.length === 0) {
    // Nothing changes: no UPDATE, `updated_at` stays, the success is recorded as NOOP (UCR-160-008 (2)).
    await audited("NOOP", locked.sale_control_state, []);
    await setTransportIdempotencyResult(client, handle, {
      type: RESULT_TYPE,
      refs: [input.offeringRef],
    });
    const same = await readOffering(client, input.offeringRef);
    if (same === undefined) throw new Error("Entry Offering vanished");
    if (!input.respondable(same)) throw new EntryOfferingUnrespondableError();
    return { status: "noop", offering: same };
  }

  // The conditional UPDATE: only the changed columns, and `updated_at` moves forward by at least a millisecond (DB-TIM-004).
  const values: unknown[] = [locked.id];
  const sets = assigned.map(({ spec, value }) => {
    values.push(value);
    return `${spec.column} = $${values.length}${spec.cast}`;
  });
  values.push(changes.salesCapacity ?? locked.sales_capacity);
  const written = await client.query(
    `UPDATE app.entry_ticket_offerings
        SET ${sets.join(", ")},
            updated_at = greatest(transaction_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')
      WHERE id = $1::bigint
        AND held_quantity::bigint + committed_quantity <= $${values.length}::bigint`,
    values,
  );
  // The row is locked and re-evaluated, so it matches; a miss is a defect of this judgement, never an input error.
  if (written.rowCount !== 1) throw new Error("Entry Offering UPDATE matched no row");
  await audited(
    "COMMITTED",
    changes.saleControlState ?? locked.sale_control_state,
    assigned.map(({ spec }) => spec.field),
  );
  await setTransportIdempotencyResult(client, handle, {
    type: RESULT_TYPE,
    refs: [input.offeringRef],
  });
  const updated = await readOffering(client, input.offeringRef);
  if (updated === undefined) throw new Error("Entry Offering vanished");
  if (!input.respondable(updated)) throw new EntryOfferingUnrespondableError();
  return { status: "updated", offering: updated };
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

export function createEntryOfferingAdminRepository(pool: Pool) {
  return {
    /** API-ADM-ENT-SALES-001. One page, newest first; reads `limit + 1` rows to know whether there is more. */
    async list(
      filter: EntryOfferingListFilter,
      page: EntryOfferingListPage,
    ): Promise<EntryOfferingList> {
      if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const startedAt = performance.now();
      let rows: RowStatementRow[];
      try {
        const result = await pool.query<RowStatementRow>(LIST_STATEMENT, [
          filter.saleControlState ?? null,
          page.after?.createdAt ?? null,
          page.after?.offeringRef ?? null,
          page.limit + 1,
        ]);
        rows = result.rows;
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: LIST_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      return {
        kind: "listed",
        hasMore: rows.length > page.limit,
        offerings: rows.slice(0, page.limit).map(rowOf),
      };
    },

    /** API-ADM-ENT-SALES-002. One autocommit statement. */
    async read(offeringRef: string): Promise<EntryOfferingRead> {
      requireUuid(offeringRef, "offeringRef");
      const startedAt = performance.now();
      let row: RowStatementRow | undefined;
      try {
        row = (await pool.query<RowStatementRow>(READ_STATEMENT, [offeringRef])).rows[0];
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: READ_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      return row === undefined ? { kind: "not_found" } : { kind: "found", offering: rowOf(row) };
    },

    /**
     * API-ADM-ENT-SALES-003. Order of statements: see the head of this file. `commit_unknown` is a lost COMMIT answer of a success,
     * a NOOP or a replay (the same key settles it as a replay); a refusal is answered as it is (nothing to commit). `unavailable`
     * is a temporary database failure and `audit_write_failed` an Audit Event that could not be inserted (rolled back); any other
     * failure (a CHECK violation) throws.
     */
    async update(input: EntryOfferingUpdateInput): Promise<EntryOfferingUpdateResult> {
      checkUpdate(input);
      const audit: AuditFailures = { thrown: new WeakSet(), inFlight: false };
      try {
        // The result of the attempt whose COMMIT was sent: transaction() answers commit_unknown only after that attempt's callback
        // returned, and never retries after it. Reset at the start of every attempt, so an earlier attempt's result is never used.
        const attempt: { result: EntryOfferingUpdateResult | undefined } = { result: undefined };
        const done = await transaction(
          pool,
          async (client) => {
            attempt.result = undefined;
            attempt.result = await updateOnce(client, input, audit);
            return attempt.result;
          },
          { queryName: UPDATE_QUERY },
        );
        if (done.status === "committed") return done.value;
        // A refusal went back to the SAVEPOINT taken before the claim, so its COMMIT had nothing to commit: whether that empty
        // COMMIT was answered changes nothing, and the refusal is answered (the caller writes its denial Audit Event,
        // SPEC-110 section 48.1 Transaction, SPEC-160 section 36.3). A success, a NOOP and a replay stay commit_unknown (the
        // same key settles them).
        const decided = attempt.result;
        return decided !== undefined && isRefusal(decided) ? decided : { status: "commit_unknown" };
      } catch (error) {
        const temporary = isDatabaseTemporaryFailure(error);
        if (endedByAuditInsert(audit, error))
          return { status: "audit_write_failed", failure: temporary ? "temporary" : "unexpected" };
        if (temporary) return { status: "unavailable" };
        throw error;
      }
    },

    /**
     * SPEC-160 section 36.3: the denial Audit Event of a refusal, in its own short transaction (one INSERT) after the business
     * transaction ended. Any failure is `failed` (a temporary database failure or a lost COMMIT answer is `temporary`), never a throw:
     * the caller answers the original refusal and logs the failure.
     */
    async recordDenial(input: EntryOfferingDenialInput): Promise<EntryOfferingDenialResult> {
      try {
        const summary = input.summary;
        const done = await transaction(
          pool,
          (client) =>
            insertAuditEvent(client, {
              auditEventType: "PRIVILEGED_OPERATION_DENIED",
              actorType: input.actorType,
              actorRef: input.actorProfileRef,
              effectiveRole: input.effectiveRole,
              capability: CAPABILITY,
              operationId: input.operationId,
              operationExecutionId: input.operationExecutionId,
              requestId: input.requestId,
              targetType: input.targetRef === null ? null : "ENTRY_TICKET_OFFERING",
              targetRef: input.targetRef,
              preconditionResult: "FAILED",
              auditResult: "REJECTED",
              ...(input.reasonCode === "CAPABILITY_DENIED"
                ? { failureClass: "SECURITY_FAILURE" as const }
                : {}),
              reasonCode: input.reasonCode,
              transportIdempotencyFp: null,
              change:
                summary === null
                  ? null
                  : ENTRY_AUDIT_CHANGE.change({
                      summary: {
                        sales_capacity_before: summary.salesCapacityBefore,
                        sales_capacity_after: summary.salesCapacityAfter,
                        held_quantity: summary.heldQuantity,
                        committed_quantity: summary.committedQuantity,
                      },
                    }),
            }),
          { queryName: DENIAL_QUERY },
        );
        return done.status === "committed"
          ? { status: "written" }
          : { status: "failed", failure: "temporary" };
      } catch (error) {
        return {
          status: "failed",
          failure: isDatabaseTemporaryFailure(error) ? "temporary" : "unexpected",
        };
      }
    },
  };
}
