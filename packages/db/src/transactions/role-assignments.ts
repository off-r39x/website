// SPEC-110 §48 API-ADM-ROL-001 (UCR-110-024, §48.3.7, §12), SPEC-100 app.role_assignments: the Administrator's list of
// Role Assignments. ONE autocommit statement (no transaction, no lock, no write). The Operation is not scoped to an owner:
// who may read is decided by the Role and Capability guard before this module is reached (AR-ROLE-006), so the statement
// has no actor parameter. Every filter is a bound parameter of one constant statement text. The order is
// `granted_at DESC, public_ref DESC`; the next page is a keyset after the (microsecond granted_at, public_ref) position and
// `limit + 1` rows are read to know `hasMore`. The period filters compare the instant the client sent, both ends inclusive.
// Only Public References leave this module (a granter and a revoker are the Business Profiles' Public References; no Email,
// display name, Auth Subject or internal id is selected). A failure is logged here once under `role_assignments.list`, and a
// temporary one is `unavailable`, never an empty page (REL-DB-009).
//
// PR-L2-4b adds the mutations of API-ADM-ROL-002 (grant) and API-ADM-ROL-003 (deactivate), SPEC-110 §48, SPEC-100 §14.2 / §47 / §48:
// one transaction each (DB-IDM-002). Order of work: SAVEPOINT `role_assignment`, the replay record claim (before any business row
// lock), [grant: the target's resolution], the Administrator-set advisory lock (an ADMINISTRATOR grant or deactivation only), the
// Actor's active ADMINISTRATOR row `FOR SHARE` (re-evaluated at every call, held to the commit), the target's `FOR UPDATE`, [a
// deactivation of an ADMINISTRATOR: the count of the other active Administrators], the write, the Audit Event, the record's result.
// A refusal rolls back to the SAVEPOINT (so the transaction commits empty: no record, no Audit Event, API-IDM-004); the denial Audit
// Event is written by `recordDenial` in its own short transaction afterwards (SPEC-160 §36.3). A Role Assignment is never DELETEd.

import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import { defineAuditChange, insertAuditEvent } from "../audit-events.ts";
import { isDatabaseTemporaryFailure, sqlState, typeDirectQueryFailure } from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyHandle,
} from "../idempotency-records.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";

export type RoleAssignmentRoleValue = "STAFF" | "ADMINISTRATOR";
export type RoleAssignmentStateValue = "ACTIVE" | "REVOKED";

export type RoleAssignmentListFilter = {
  role?: RoleAssignmentRoleValue | undefined;
  state?: RoleAssignmentStateValue | undefined;
  /** The Public Reference of the target Business Profile, lower case. */
  targetProfileRef?: string | undefined;
  /** An instant as the client sent it (year 0000 is 1 BC: postgresInstant); the comparison is inclusive. */
  grantedFrom?: string | undefined;
  /** An instant as the client sent it (year 0000 is 1 BC: postgresInstant); the comparison is inclusive. */
  grantedTo?: string | undefined;
};

export type RoleAssignmentListPage = {
  /** Continue after this position (`grantedAt` is the microsecond sort key); undefined is the first page. */
  after: { grantedAt: string; roleAssignmentRef: string } | undefined;
  /** 1 to 100. */
  limit: number;
};

export type RoleAssignmentRow = {
  roleAssignmentRef: string;
  targetProfileRef: string;
  role: RoleAssignmentRoleValue;
  state: RoleAssignmentStateValue;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  grantedAt: string;
  /** `YYYY-MM-DDTHH:mm:ss.ffffffZ`: the position of the next page. */
  sortKey: string;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or null while ACTIVE. */
  revokedAt: string | null;
  grantedByProfileRef: string | null;
  revokedByProfileRef: string | null;
};

export type RoleAssignmentList =
  | { kind: "listed"; assignments: RoleAssignmentRow[]; hasMore: boolean }
  | { kind: "unavailable" };

// ---- API-ADM-ROL-002 / 003 contract (PR-L2-4b) -----------------------------------------------------------------------------

/** What the replay record of the Operation is built from (digests only, DB-IDM-001). */
export type RoleTransportClaim = {
  /** The Public Reference of the Actor's Business Profile (lowercase UUID). */
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
};
/** What the Audit Event of the Operation takes from the request (SPEC-160 §33). */
export type RoleAuditContext = { requestId: string; operationExecutionId: string };

export type RoleGrantInput = {
  claim: RoleTransportClaim;
  /** The Public Reference of the Administrator who grants (the Principal's Business Profile). */
  actorProfileRef: string;
  /** The Public Reference of the Business Profile that receives the Role (lowercase UUID). */
  targetProfileRef: string;
  role: RoleAssignmentRoleValue;
  audit: RoleAuditContext;
};
export type RoleDeactivateInput = {
  claim: RoleTransportClaim;
  actorProfileRef: string;
  roleAssignmentRef: string;
  /** What `findForDeactivation` answered for the reference (the Profile and the Role of a row never change). */
  targetProfileRef: string;
  role: RoleAssignmentRoleValue;
  audit: RoleAuditContext;
};
export type RoleGrantResult =
  | { status: "created" | "existing" | "replay"; assignment: RoleAssignmentRow }
  | {
      status: "reused" | "not_found" | "self" | "actor_revoked" | "commit_unknown" | "unavailable";
    };
export type RoleDeactivateResult =
  | { status: "revoked" | "already_revoked" | "replay"; assignment: RoleAssignmentRow }
  | {
      status:
        | "reused"
        | "self"
        | "actor_revoked"
        | "last_administrator"
        | "commit_unknown"
        | "unavailable";
    };
export type RoleAssignmentLookup =
  | {
      kind: "found";
      roleAssignmentRef: string;
      targetProfileRef: string;
      role: RoleAssignmentRoleValue;
    }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export type RoleOperationId = "API-ADM-ROL-001" | "API-ADM-ROL-002" | "API-ADM-ROL-003";
/** SPEC-160 §24 safe reason codes of a refusal. */
export type RoleDenialReason =
  | "AUTHORIZATION_DENIED"
  | "LAST_ADMINISTRATOR_PROTECTION"
  | "CAPABILITY_DENIED";
export type RoleDenialInput = {
  operationId: RoleOperationId;
  requestId: string;
  operationExecutionId: string;
  /** A Capability denial: STAFF or AUTHENTICATED_USER; a refusal after the guard: ADMINISTRATOR. */
  actorType: "ADMINISTRATOR" | "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  /** ADMINISTRATOR for a refusal after the guard; null for a Capability denial (no Role was used to authorize). */
  effectiveRole: "ADMINISTRATOR" | null;
  reasonCode: RoleDenialReason;
  /** The Public Reference of the Role Assignment the request named, or null. */
  targetRef: string | null;
  /** `role` and `target_profile_ref` of the safe summary, or null for a Capability denial. */
  summary: { role: RoleAssignmentRoleValue; targetProfileRef: string } | null;
};
export type RoleDenialResult =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };

// SPEC-160 §35: role, assignment state and the target profile's Public Reference only.
const ROLE_AUDIT_CHANGE = defineAuditChange({
  operationIds: ["API-ADM-ROL-001", "API-ADM-ROL-002", "API-ADM-ROL-003"],
  states: ["ACTIVE", "REVOKED"],
  fields: ["role", "state"],
  summary: {
    role: { kind: "enum", values: ["STAFF", "ADMINISTRATOR"] },
    target_profile_ref: { kind: "publicRef" },
  },
});

const GRANT_QUERY = "role_assignments.grant";
const DEACTIVATE_QUERY = "role_assignments.revoke_active";
const LOOKUP_QUERY = "role_assignments.find_for_deactivation";
const DENIAL_QUERY = "role_assignments.denial_audit";
const SAVEPOINT = "role_assignment";
const RESULT_TYPE = "ROLE_ASSIGNMENT";
const CAPABILITY = "role_assignment.manage";
const ACTIVE_UNIQUE = "ux_role_assignments_profile_role_active";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const LIST_QUERY = "role_assignments.list";
const wireTime = (column: string, precision: "MS" | "US") =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.${precision}"Z"')`;

/**
 * The PostgreSQL input form of a canonical filter instant (`YYYY-MM-DDTHH:MM:SS.ffffffZ`, or `10000-01-01T00:00:00.000000Z`
 * after a round-up). PostgreSQL reads a year of five digits as written but has no year 0: ISO 8601 year 0000 is 1 BC, written
 * `0001-...Z BC`. Every other year is passed as written (SPEC-110 §48.3, UCR-110-025 item 5).
 */
export function postgresInstant(canonical: string): string {
  return canonical.startsWith("0000-") ? `0001-${canonical.slice(5)} BC` : canonical;
}

const LIST_STATEMENT = `
  SELECT ra.public_ref::text AS role_assignment_ref, t.public_ref::text AS target_profile_ref, ra.role, ra.state,
    ${wireTime("ra.granted_at", "MS")} AS granted_at,
    ${wireTime("ra.granted_at", "US")} AS sort_key,
    ${wireTime("ra.revoked_at", "MS")} AS revoked_at,
    g.public_ref::text AS granted_by_profile_ref, v.public_ref::text AS revoked_by_profile_ref
  FROM app.role_assignments ra
  JOIN app.business_profiles t ON t.id = ra.profile_id
  LEFT JOIN app.business_profiles g ON g.id = ra.granted_by_profile_id
  LEFT JOIN app.business_profiles v ON v.id = ra.revoked_by_profile_id
  WHERE ($1::text IS NULL OR ra.role = $1::text)
    AND ($2::text IS NULL OR ra.state = $2::text)
    AND ($3::uuid IS NULL OR t.public_ref = $3::uuid)
    AND ($4::timestamptz IS NULL OR ra.granted_at >= $4::timestamptz)
    AND ($5::timestamptz IS NULL OR ra.granted_at <= $5::timestamptz)
    AND ($6::timestamptz IS NULL OR (ra.granted_at, ra.public_ref) < ($6::timestamptz, $7::uuid))
  ORDER BY ra.granted_at DESC, ra.public_ref DESC
  LIMIT $8::int`;

const SUMMARY_STATEMENT = `
  SELECT ra.public_ref::text AS role_assignment_ref, t.public_ref::text AS target_profile_ref, ra.role, ra.state,
    ${wireTime("ra.granted_at", "MS")} AS granted_at,
    ${wireTime("ra.granted_at", "US")} AS sort_key,
    ${wireTime("ra.revoked_at", "MS")} AS revoked_at,
    g.public_ref::text AS granted_by_profile_ref, v.public_ref::text AS revoked_by_profile_ref
  FROM app.role_assignments ra
  JOIN app.business_profiles t ON t.id = ra.profile_id
  LEFT JOIN app.business_profiles g ON g.id = ra.granted_by_profile_id
  LEFT JOIN app.business_profiles v ON v.id = ra.revoked_by_profile_id
  WHERE ra.public_ref = $1::uuid`;

const LOOKUP_STATEMENT = `
  SELECT ra.public_ref::text AS role_assignment_ref, t.public_ref::text AS target_profile_ref, ra.role
  FROM app.role_assignments ra
  JOIN app.business_profiles t ON t.id = ra.profile_id
  WHERE ra.public_ref = $1::uuid`;

// The Actor's active ADMINISTRATOR row, locked FOR SHARE until the commit (plan G-3 B): a concurrent revocation of it waits.
const ACTOR_STATEMENT = `
  SELECT ra.profile_id::text AS actor_profile_id
    FROM app.role_assignments ra
    JOIN app.business_profiles p ON p.id = ra.profile_id
   WHERE p.public_ref = $1::uuid AND ra.role = 'ADMINISTRATOR' AND ra.state = 'ACTIVE'
   FOR SHARE OF ra`;

type ListStatementRow = {
  role_assignment_ref: string;
  target_profile_ref: string;
  role: RoleAssignmentRoleValue;
  state: RoleAssignmentStateValue;
  granted_at: string;
  sort_key: string;
  revoked_at: string | null;
  granted_by_profile_ref: string | null;
  revoked_by_profile_ref: string | null;
};

// ---- shared pieces of the two transactions ----------------------------------------------------------------------------------

const requireUuid = (value: unknown, field: string): void => {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RangeError(`${field} must be a lowercase UUID`);
};
const requireDigest = (value: unknown, field: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new RangeError(`${field} must be 32 bytes`);
};
const requireRole = (value: unknown): void => {
  if (value !== "STAFF" && value !== "ADMINISTRATOR")
    throw new RangeError("role must be STAFF or ADMINISTRATOR");
};
function checkMutation(
  input: {
    claim: RoleTransportClaim;
    actorProfileRef: string;
    targetProfileRef: string;
    role: RoleAssignmentRoleValue;
    audit: RoleAuditContext;
  },
  operationId: string,
): void {
  requireUuid(input.actorProfileRef, "actorProfileRef");
  requireUuid(input.targetProfileRef, "targetProfileRef");
  requireRole(input.role);
  requireUuid(input.audit.requestId, "requestId");
  requireUuid(input.audit.operationExecutionId, "operationExecutionId");
  requireUuid(input.claim.principalProfileRef, "principalProfileRef");
  requireDigest(input.claim.keyDigest, "keyDigest");
  requireDigest(input.claim.requestDigest, "requestDigest");
  if (input.claim.operationId !== operationId)
    throw new RangeError("operationId is not the Operation's");
  if (input.claim.principalProfileRef !== input.actorProfileRef)
    throw new RangeError("the claim's Principal is not the Actor");
}

async function readSummary(client: PoolClient, ref: string): Promise<RoleAssignmentRow> {
  const result = await client.query<ListStatementRow>(SUMMARY_STATEMENT, [ref]);
  const row = result.rows[0];
  if (row === undefined) throw new Error("Role Assignment vanished");
  return rowOf(row);
}

function rowOf(row: ListStatementRow): RoleAssignmentRow {
  return {
    roleAssignmentRef: row.role_assignment_ref,
    targetProfileRef: row.target_profile_ref,
    role: row.role,
    state: row.state,
    grantedAt: row.granted_at,
    sortKey: row.sort_key,
    revokedAt: row.revoked_at,
    grantedByProfileRef: row.granted_by_profile_ref,
    revokedByProfileRef: row.revoked_by_profile_ref,
  };
}

/** The Actor's active ADMINISTRATOR row, locked FOR SHARE; undefined when the Actor holds none now. */
async function lockActor(client: PoolClient, actorProfileRef: string): Promise<string | undefined> {
  const actor = await client.query<{ actor_profile_id: string }>(ACTOR_STATEMENT, [
    actorProfileRef,
  ]);
  return actor.rows[0]?.actor_profile_id;
}

/** SPEC-100 §14.2 / §48: the Administrator set is changed one operation at a time. */
async function lockAdministratorSet(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('app:active-administrator-set'))");
}

type CommittedAudit = {
  operationId: "API-ADM-ROL-002" | "API-ADM-ROL-003";
  actorProfileRef: string;
  audit: RoleAuditContext;
  assignmentRef: string;
  role: RoleAssignmentRoleValue;
  targetProfileRef: string;
  /** COMMITTED changes the row; NOOP reports the state the row already had. */
  result: "COMMITTED" | "NOOP";
  before: "ACTIVE" | "REVOKED" | null;
  after: "ACTIVE" | "REVOKED";
  changedFields: readonly ("role" | "state")[];
};

async function auditOutcome(client: PoolClient, event: CommittedAudit): Promise<void> {
  await insertAuditEvent(client, {
    auditEventType: "PRIVILEGED_OPERATION",
    actorType: "ADMINISTRATOR",
    actorRef: event.actorProfileRef,
    effectiveRole: "ADMINISTRATOR",
    capability: CAPABILITY,
    operationId: event.operationId,
    operationExecutionId: event.audit.operationExecutionId,
    requestId: event.audit.requestId,
    targetType: "ROLE_ASSIGNMENT",
    targetRef: event.assignmentRef,
    preconditionResult: "PASSED",
    auditResult: event.result,
    transportIdempotencyFp: null,
    change: ROLE_AUDIT_CHANGE.change({
      beforeState: event.before,
      afterState: event.after,
      changedFields: event.changedFields,
      summary: { role: event.role, target_profile_ref: event.targetProfileRef },
    }),
  });
}

/** What a `replay` shows: the assignment the first execution named, as it is now (plan S-3). */
async function replayed(
  client: PoolClient,
  result: { type: string; refs: readonly string[] } | null,
): Promise<RoleAssignmentRow> {
  const ref = result?.refs[0];
  if (
    result === null ||
    result.type !== RESULT_TYPE ||
    result.refs.length !== 1 ||
    ref === undefined
  )
    throw new Error("Role Assignment record has no result");
  return readSummary(client, ref);
}

function isActiveUniqueViolation(error: unknown): boolean {
  return (
    sqlState(error) === "23505" &&
    typeof error === "object" &&
    error !== null &&
    "constraint" in error &&
    error.constraint === ACTIVE_UNIQUE
  );
}

async function back(client: PoolClient): Promise<void> {
  await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
}

/**
 * A replay is still the Actor's request: the steps that can change after the record was written come again, in their order,
 * before the recorded outcome (SPEC-110 §48 ROL-002 / ROL-003, §18.1 API-IDM-007: the Operation's rules are not overridden by the
 * record). For a grant, step (1) resolves the target again (grantOnce); for a deactivation, step (1) is the route's lookup, which
 * every request makes. Step (2) compares two references the request digest fixes, so it cannot change. Step (3), here, is the
 * Actor's re-evaluation (under the Administrator-set lock for an Administrator Role). When every step still passes the replay shows
 * the assignment the first execution named, as it is now; nothing else is decided again and no Audit Event is written. When the
 * Actor is not an Administrator any more, the transaction goes back to its SAVEPOINT and the answer is 403.
 */
async function actorStillAdministrator(
  client: PoolClient,
  input: { actorProfileRef: string; role: RoleAssignmentRoleValue },
): Promise<boolean> {
  if (input.role === "ADMINISTRATOR") await lockAdministratorSet(client);
  if ((await lockActor(client, input.actorProfileRef)) !== undefined) return true;
  await back(client);
  return false;
}

/** Step (1) of a grant: a Business Profile the Identity Directory knows (the Email's verification is not looked at). */
async function resolveTarget(
  client: PoolClient,
  targetProfileRef: string,
): Promise<{ id: string; ref: string } | undefined> {
  const target = (
    await client.query<{ id: string; ref: string; has_identity: boolean }>(
      `SELECT p.id::text AS id, p.public_ref::text AS ref, (d.auth_subject IS NOT NULL) AS has_identity
         FROM app.business_profiles p
         LEFT JOIN auth_read.identity_directory d ON d.auth_subject = p.auth_subject
        WHERE p.public_ref = $1::uuid`,
      [targetProfileRef],
    )
  ).rows[0];
  return target?.has_identity ? { id: target.id, ref: target.ref } : undefined;
}

/** One pass of the grant, from the SAVEPOINT to the answer (the caller goes back and tries again once on a lost race). */
async function grantOnce(client: PoolClient, input: RoleGrantInput): Promise<RoleGrantResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    // (1) again: the target may have left the Identity Directory since the record was written (404 before the Actor's 403).
    if ((await resolveTarget(client, input.targetProfileRef)) === undefined) {
      await back(client);
      return { status: "not_found" };
    }
    if (!(await actorStillAdministrator(client, input))) return { status: "actor_revoked" };
    return { status: "replay", assignment: await replayed(client, claim.result) };
  }
  const handle: TransportIdempotencyHandle = claim.handle;

  // (1) The target: a Business Profile the directory knows (the Email's verification is not looked at).
  const target = await resolveTarget(client, input.targetProfileRef);
  if (target === undefined) {
    await back(client);
    return { status: "not_found" };
  }
  // (2) Nobody grants a Role to themselves, whatever the Role.
  if (target.ref === input.actorProfileRef) {
    await back(client);
    return { status: "self" };
  }
  if (input.role === "ADMINISTRATOR") await lockAdministratorSet(client);
  // (3) The Actor must still be an active Administrator.
  const actorId = await lockActor(client, input.actorProfileRef);
  if (actorId === undefined) {
    await back(client);
    return { status: "actor_revoked" };
  }
  // (4) An ACTIVE assignment of the Role exists already (another key, or a lost race): the answer is that one.
  const existing = (
    await client.query<{ ref: string }>(
      `SELECT ra.public_ref::text AS ref FROM app.role_assignments ra
        WHERE ra.profile_id = $1::bigint AND ra.role = $2 AND ra.state = 'ACTIVE' FOR UPDATE`,
      [target.id, input.role],
    )
  ).rows[0];
  const audit = {
    operationId: "API-ADM-ROL-002",
    actorProfileRef: input.actorProfileRef,
    audit: input.audit,
    role: input.role,
    targetProfileRef: target.ref,
  } as const;
  if (existing !== undefined) {
    await auditOutcome(client, {
      ...audit,
      assignmentRef: existing.ref,
      result: "NOOP",
      before: "ACTIVE",
      after: "ACTIVE",
      changedFields: [],
    });
    await setTransportIdempotencyResult(client, handle, {
      type: RESULT_TYPE,
      refs: [existing.ref],
    });
    return { status: "existing", assignment: await readSummary(client, existing.ref) };
  }
  // (5) A new assignment.
  const created = (
    await client.query<{ ref: string }>(
      `INSERT INTO app.role_assignments(profile_id, role, state, granted_by_profile_id)
       VALUES ($1::bigint, $2, 'ACTIVE', $3::bigint) RETURNING public_ref::text AS ref`,
      [target.id, input.role, actorId],
    )
  ).rows[0];
  if (created === undefined) throw new Error("Role Assignment INSERT returned no row");
  await auditOutcome(client, {
    ...audit,
    assignmentRef: created.ref,
    result: "COMMITTED",
    before: null,
    after: "ACTIVE",
    changedFields: ["role", "state"],
  });
  await setTransportIdempotencyResult(client, handle, { type: RESULT_TYPE, refs: [created.ref] });
  return { status: "created", assignment: await readSummary(client, created.ref) };
}

async function deactivateOnce(
  client: PoolClient,
  input: RoleDeactivateInput,
): Promise<RoleDeactivateResult> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  const claim = await claimTransportIdempotency(client, input.claim);
  if (claim.status === "reused") {
    await back(client);
    return { status: "reused" };
  }
  if (claim.status === "replay") {
    if (!(await actorStillAdministrator(client, input))) return { status: "actor_revoked" };
    return { status: "replay", assignment: await replayed(client, claim.result) };
  }
  const handle: TransportIdempotencyHandle = claim.handle;

  // (2) Nobody deactivates their own assignment: whatever its Role and state (a REVOKED one is no exception).
  if (input.targetProfileRef === input.actorProfileRef) {
    await back(client);
    return { status: "self" };
  }
  if (input.role === "ADMINISTRATOR") await lockAdministratorSet(client);
  // (3) The Actor must still be an active Administrator.
  const actorId = await lockActor(client, input.actorProfileRef);
  if (actorId === undefined) {
    await back(client);
    return { status: "actor_revoked" };
  }
  const target = (
    await client.query<{ id: string; state: "ACTIVE" | "REVOKED" }>(
      `SELECT ra.id::text AS id, ra.state FROM app.role_assignments ra WHERE ra.public_ref = $1::uuid FOR UPDATE`,
      [input.roleAssignmentRef],
    )
  ).rows[0];
  // The table has no DELETE grant: a row the lookup found is still there.
  if (target === undefined) throw new Error("Role Assignment vanished");
  const audit = {
    operationId: "API-ADM-ROL-003",
    actorProfileRef: input.actorProfileRef,
    audit: input.audit,
    assignmentRef: input.roleAssignmentRef,
    role: input.role,
    targetProfileRef: input.targetProfileRef,
  } as const;
  // (4) Already REVOKED (another key): the answer is the existing state.
  if (target.state === "REVOKED") {
    await auditOutcome(client, {
      ...audit,
      result: "NOOP",
      before: "REVOKED",
      after: "REVOKED",
      changedFields: [],
    });
    await setTransportIdempotencyResult(client, handle, {
      type: RESULT_TYPE,
      refs: [input.roleAssignmentRef],
    });
    return {
      status: "already_revoked",
      assignment: await readSummary(client, input.roleAssignmentRef),
    };
  }
  // (5) The last Administrator stays: another active Administrator must remain. The Actor's own row (locked above) counts, so a
  // count of 0 does not arise through the API; the check stays as the layer SPEC-100 §14.2 requires.
  if (input.role === "ADMINISTRATOR") {
    const others = (
      await client.query<{ n: string | number }>(
        `SELECT count(*) AS n FROM app.role_assignments
          WHERE role = 'ADMINISTRATOR' AND state = 'ACTIVE' AND id <> $1::bigint`,
        [target.id],
      )
    ).rows[0];
    if (others === undefined || Number(others.n) === 0) {
      await back(client);
      return { status: "last_administrator" };
    }
  }
  // (6) The conditional UPDATE: the row was locked above, so it is still ACTIVE.
  const revoked = await client.query<{ ref: string }>(
    `UPDATE app.role_assignments
        SET state = 'REVOKED', revoked_at = transaction_timestamp(), revoked_by_profile_id = $2::bigint
      WHERE id = $1::bigint AND state = 'ACTIVE' RETURNING public_ref::text AS ref`,
    [target.id, actorId],
  );
  if (revoked.rows.length !== 1) throw new Error("Role Assignment UPDATE matched no row");
  await auditOutcome(client, {
    ...audit,
    result: "COMMITTED",
    before: "ACTIVE",
    after: "REVOKED",
    changedFields: ["state"],
  });
  await setTransportIdempotencyResult(client, handle, {
    type: RESULT_TYPE,
    refs: [input.roleAssignmentRef],
  });
  return { status: "revoked", assignment: await readSummary(client, input.roleAssignmentRef) };
}

export function createRoleAssignmentRepository(pool: Pool) {
  return {
    /** API-ADM-ROL-001. One page of Role Assignments, newest first; reads `limit + 1` rows to know whether there is more. */
    async list(
      filter: RoleAssignmentListFilter,
      page: RoleAssignmentListPage,
    ): Promise<RoleAssignmentList> {
      if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const startedAt = performance.now();
      let rows: ListStatementRow[];
      try {
        const result = await pool.query<ListStatementRow>(LIST_STATEMENT, [
          filter.role ?? null,
          filter.state ?? null,
          filter.targetProfileRef ?? null,
          filter.grantedFrom === undefined ? null : postgresInstant(filter.grantedFrom),
          filter.grantedTo === undefined ? null : postgresInstant(filter.grantedTo),
          page.after?.grantedAt ?? null,
          page.after?.roleAssignmentRef ?? null,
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
        assignments: rows.slice(0, page.limit).map(rowOf),
      };
    },
    /**
     * API-ADM-ROL-002. Order of statements (SPEC-110 §48, plan D-5, D-8): see the head of this file. A refusal rolls back to the
     * SAVEPOINT and leaves nothing behind. An ACTIVE Role Assignment that already exists is `existing` (another key, or a lost
     * race: SQLSTATE 23505 on `ux_role_assignments_profile_role_active` goes back to the SAVEPOINT once and reads the winner);
     * the same key again is `replay` and shows the assignment as it is now (S-3). `commit_unknown` is a lost COMMIT answer and
     * `unavailable` a temporary database failure; any other failure (an Audit Event that cannot be written: 42501) throws.
     */
    async grant(input: RoleGrantInput): Promise<RoleGrantResult> {
      checkMutation(input, "API-ADM-ROL-002");
      try {
        const done = await transaction(
          pool,
          async (client): Promise<RoleGrantResult> => {
            for (let attempt = 1; ; attempt += 1) {
              try {
                return await grantOnce(client, input);
              } catch (error) {
                if (attempt > 1 || !isActiveUniqueViolation(error)) throw error;
                await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
              }
            }
          },
          { queryName: GRANT_QUERY },
        );
        return done.status === "committed" ? done.value : { status: "commit_unknown" };
      } catch (error) {
        if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
        throw error;
      }
    },

    /** API-ADM-ROL-003, `queryName: role_assignments.revoke_active`. Order of statements: see the head of this file. */
    async deactivate(input: RoleDeactivateInput): Promise<RoleDeactivateResult> {
      checkMutation(input, "API-ADM-ROL-003");
      requireUuid(input.roleAssignmentRef, "roleAssignmentRef");
      try {
        const done = await transaction(pool, (client) => deactivateOnce(client, input), {
          queryName: DEACTIVATE_QUERY,
        });
        return done.status === "committed" ? done.value : { status: "commit_unknown" };
      } catch (error) {
        if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
        throw error;
      }
    },

    /**
     * What the route resolves before it consumes Stage 3 (SEC-ABU-029): the Role Assignment, its target Profile's Public
     * Reference and its Role, in ONE autocommit statement (no lock, no write). `profile_id` and `role` are never updated and the
     * table has no DELETE, so the answer holds inside the later transaction.
     */
    async findForDeactivation(roleAssignmentRef: string): Promise<RoleAssignmentLookup> {
      requireUuid(roleAssignmentRef, "roleAssignmentRef");
      const startedAt = performance.now();
      let row:
        | { role_assignment_ref: string; target_profile_ref: string; role: RoleAssignmentRoleValue }
        | undefined;
      try {
        row = (await pool.query(LOOKUP_STATEMENT, [roleAssignmentRef])).rows[0];
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: LOOKUP_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      if (row === undefined) return { kind: "not_found" };
      return {
        kind: "found",
        roleAssignmentRef: row.role_assignment_ref,
        targetProfileRef: row.target_profile_ref,
        role: row.role,
      };
    },

    /**
     * SPEC-160 §36.3: the denial Audit Event of a refusal, in its own short transaction (one INSERT) after the business
     * transaction ended. Any failure is `failed` (classified `temporary` for a temporary database failure or a lost COMMIT answer (`commit_unknown`), else `unexpected`), never a throw: the caller answers the original refusal and logs the failure.
     */
    async recordDenial(input: RoleDenialInput): Promise<RoleDenialResult> {
      try {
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
              targetType: input.targetRef === null ? null : "ROLE_ASSIGNMENT",
              targetRef: input.targetRef,
              preconditionResult: "FAILED",
              auditResult: "REJECTED",
              failureClass: "SECURITY_FAILURE",
              reasonCode: input.reasonCode,
              transportIdempotencyFp: null,
              change:
                input.summary === null
                  ? null
                  : ROLE_AUDIT_CHANGE.change({
                      summary: {
                        role: input.summary.role,
                        target_profile_ref: input.summary.targetProfileRef,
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
