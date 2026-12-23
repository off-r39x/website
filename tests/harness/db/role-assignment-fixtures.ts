import type { Client } from "pg";
import { type Seeded, seedOwner } from "./owner-order-fixtures.ts";

// PR-L2-4a test harness for API-ADM-ROL-001 and PR-L2-4b for API-ADM-ROL-002 / 003 (SPEC-110 §48, §48.3.7, UCR-110-024; SPEC-100 app.role_assignments of migration
// 0001). Synthetic rows only (no real name or Email address; the display names are fixed markers that the answer must not
// contain), written by the setup identity (the administrator connection); the repository under test runs as
// app_api_runtime. Nothing here is reachable from production code (production-no-tests). `seedOwner` of the owner Order
// harness makes the Business Profiles; this file adds the Role Assignments an Administrator list looks at and reads them
// back in the wire format, independently of the code under test.

export { type Seeded, seedOwner };

/** A Business Profile and the Auth Subject its stub Principal names. */
export type SeededProfile = Seeded & { authSubject: string };

export interface RoleAssignmentSeed {
  /** The Profile that holds the Role. */
  profile: Seeded;
  role: "STAFF" | "ADMINISTRATOR";
  state: "ACTIVE" | "REVOKED";
  /** `null` is a row nobody granted through the API (the initial Administrator bootstrap). */
  grantedBy: Seeded | null;
  /** An instant with microseconds, UTC, `...Z`. */
  grantedAt: string;
  /** Required for REVOKED (ck_role_assignments_revocation): an instant with microseconds, UTC. */
  revokedAt?: string;
  revokedBy?: Seeded | null;
  /** Fixes the Public Reference (otherwise gen_random_uuid()). */
  ref?: string;
}

/** One Role Assignment row written as the administrator connection; returns its internal id and Public Reference. */
export async function seedRoleAssignment(admin: Client, seed: RoleAssignmentSeed): Promise<Seeded> {
  if (seed.state === "REVOKED" && seed.revokedAt === undefined)
    throw new Error("a REVOKED Role Assignment needs revokedAt");
  const row = (
    await admin.query(
      `INSERT INTO app.role_assignments(public_ref, profile_id, role, state, granted_by_profile_id,
                                        revoked_by_profile_id, granted_at, revoked_at)
       VALUES (coalesce($1::uuid, gen_random_uuid()), $2::bigint, $3, $4, $5::bigint, $6::bigint,
               $7::timestamptz, $8::timestamptz)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [
        seed.ref ?? null,
        seed.profile.id,
        seed.role,
        seed.state,
        seed.grantedBy?.id ?? null,
        seed.revokedBy?.id ?? null,
        seed.grantedAt,
        seed.revokedAt ?? null,
      ],
    )
  ).rows[0] as Seeded;
  return row;
}

/** A Business Profile with a display name (a fixed marker the Administrator list must not show). */
export async function seedNamedProfile(admin: Client, displayName: string): Promise<SeededProfile> {
  const profile = await seedOwner(admin);
  await admin.query("UPDATE app.business_profiles SET display_name = $2 WHERE id = $1::bigint", [
    profile.id,
    displayName,
  ]);
  return profile;
}

export interface StoredRoleAssignment {
  ref: string;
  targetProfileRef: string;
  role: string;
  state: string;
  /** Microseconds, UTC: the sort key. */
  sortKey: string;
  /** Milliseconds, UTC: the wire value (SPEC-110 §10). */
  grantedAt: string;
  revokedAt: string | null;
  grantedByProfileRef: string | null;
  revokedByProfileRef: string | null;
}

/** Every Role Assignment of the database, read back by the administrator in the wire format. */
export async function storedRoleAssignments(admin: Client): Promise<StoredRoleAssignment[]> {
  const rows = (
    await admin.query(
      `SELECT ra.public_ref::text AS ref, t.public_ref::text AS target_ref, ra.role, ra.state,
              to_char(ra.granted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_key,
              to_char(ra.granted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS granted_at,
              to_char(ra.revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked_at,
              g.public_ref::text AS granted_by_ref, v.public_ref::text AS revoked_by_ref
         FROM app.role_assignments ra
         JOIN app.business_profiles t ON t.id = ra.profile_id
         LEFT JOIN app.business_profiles g ON g.id = ra.granted_by_profile_id
         LEFT JOIN app.business_profiles v ON v.id = ra.revoked_by_profile_id
        ORDER BY ra.id`,
    )
  ).rows as {
    ref: string;
    target_ref: string;
    role: string;
    state: string;
    sort_key: string;
    granted_at: string;
    revoked_at: string | null;
    granted_by_ref: string | null;
    revoked_by_ref: string | null;
  }[];
  return rows.map((row) => ({
    ref: row.ref,
    targetProfileRef: row.target_ref,
    role: row.role,
    state: row.state,
    sortKey: row.sort_key,
    grantedAt: row.granted_at,
    revokedAt: row.revoked_at,
    grantedByProfileRef: row.granted_by_ref,
    revokedByProfileRef: row.revoked_by_ref,
  }));
}

/** The §48.3.7 order: `granted_at DESC, public_ref DESC` (microsecond instants and lower-case UUID text sort as PostgreSQL does). */
export const expectedRoleOrder = (rows: readonly StoredRoleAssignment[]): StoredRoleAssignment[] =>
  [...rows].sort((a, b) =>
    a.sortKey === b.sortKey ? (a.ref < b.ref ? 1 : -1) : a.sortKey < b.sortKey ? 1 : -1,
  );

/** The wire item (SPEC-110 §48, eight keys) of a stored row. */
export const wireOf = (row: StoredRoleAssignment) => ({
  role_assignment_ref: row.ref,
  target_profile_ref: row.targetProfileRef,
  role: row.role,
  state: row.state,
  granted_at: row.grantedAt,
  revoked_at: row.revokedAt,
  granted_by_profile_ref: row.grantedByProfileRef,
  revoked_by_profile_ref: row.revokedByProfileRef,
});

// ---- PR-L2-4b: members, directory identities and the rows a mutation leaves --------------------------------------------------

let memberCounter = 0;
const refOf = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/**
 * A synthetic Auth Identity in the synthetic provider the Identity Directory view reads (`installSyntheticDirectory`): the email
 * is a reserved-domain marker, never a real address. The runtime role reads the view only (SELECT on auth_read.identity_directory).
 */
export async function seedDirectoryIdentity(
  admin: Client,
  authSubject: string,
  options: { verified: boolean },
): Promise<void> {
  memberCounter += 1;
  await admin.query(
    "INSERT INTO synthetic_provider.identities(subject, current_email, verified) VALUES ($1::uuid, $2, $3)",
    [authSubject, `synthetic-${memberCounter}@example.test`, options.verified],
  );
}

/**
 * A Business Profile with fixed (counter-derived) references and a directory identity: someone the API can name. `verified`
 * defaults to true; `directory: false` makes a Profile the directory does not know (plan G-7: a 404 target).
 */
export async function seedMember(
  admin: Client,
  options: { verified?: boolean; directory?: boolean } = {},
): Promise<SeededProfile> {
  memberCounter += 1;
  const profile = await seedOwner(admin, {
    ref: refOf(0xb000 + memberCounter),
    authSubject: refOf(0xc000 + memberCounter),
  });
  if (options.directory !== false)
    await seedDirectoryIdentity(admin, profile.authSubject, { verified: options.verified ?? true });
  return profile;
}

const SEED_INSTANT = "2026-12-01T00:00:00.000000Z";
/** An ACTIVE Role Assignment written directly (not through the API): the setup of a case. */
export const giveRole = (
  admin: Client,
  profile: Seeded,
  role: "STAFF" | "ADMINISTRATOR",
  grantedBy: Seeded | null = null,
): Promise<Seeded> =>
  seedRoleAssignment(admin, {
    profile,
    role,
    state: "ACTIVE",
    grantedBy,
    grantedAt: SEED_INSTANT,
  });
/** A REVOKED Role Assignment written directly. */
export const giveRevokedRole = (
  admin: Client,
  profile: Seeded,
  role: "STAFF" | "ADMINISTRATOR",
  revokedBy: Seeded | null = null,
): Promise<Seeded> =>
  seedRoleAssignment(admin, {
    profile,
    role,
    state: "REVOKED",
    grantedBy: null,
    grantedAt: SEED_INSTANT,
    revokedAt: "2026-12-01T00:00:01.000000Z",
    revokedBy,
  });

/**
 * Every Role Assignment, replay record and Audit Event of the database is removed by the setup identity (the runtime role has no
 * DELETE on any of them): a case that counts the Administrators of the whole database (the last-Administrator count) or the
 * rows of a table starts from nothing. Business Profiles and directory identities stay.
 */
export async function resetRoleWorld(admin: Client): Promise<void> {
  await admin.query("DELETE FROM app.role_assignments");
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
}

/** The ACTIVE Administrators among `profiles` (the active-Administrator set the last-Administrator protection keeps non-empty). */
export async function activeAdministrators(
  admin: Client,
  profiles: readonly Seeded[],
): Promise<string[]> {
  return (
    await admin.query(
      `SELECT p.public_ref::text AS ref FROM app.role_assignments ra JOIN app.business_profiles p ON p.id = ra.profile_id
        WHERE ra.role = 'ADMINISTRATOR' AND ra.state = 'ACTIVE' AND ra.profile_id = ANY($1::bigint[]) ORDER BY ra.id`,
      [profiles.map((profile) => profile.id)],
    )
  ).rows.map((row) => row.ref as string);
}

/** An Audit Event of a Role Assignment Operation, in the columns plan D-9 fixes. */
export interface RoleAuditRow {
  audit_event_type: string;
  audit_result: string;
  precondition_result: string;
  actor_type: string;
  actor_ref: string | null;
  effective_role: string | null;
  capability: string | null;
  operation_id: string;
  operation_execution_id: string | null;
  request_id: string | null;
  target_type: string | null;
  target_ref: string | null;
  reason_code: string | null;
  failure_class: string | null;
  before_state: string | null;
  after_state: string | null;
  changed_fields: string[];
  safe_change_summary: Record<string, unknown>;
  transport_idempotency_fp: string | null;
  /** `occurred_at = created_at` (both are the transaction timestamp). */
  times_equal: boolean;
}

/** The Audit Events of the given Operations as the setup identity reads them (the runtime role has no SELECT), oldest first. */
export async function roleAuditRows(
  admin: Client,
  operationIds: readonly string[],
): Promise<RoleAuditRow[]> {
  return (
    await admin.query(
      `SELECT audit_event_type, audit_result, precondition_result, actor_type, actor_ref, effective_role, capability, operation_id,
              operation_execution_id::text AS operation_execution_id, request_id::text AS request_id, target_type, target_ref,
              reason_code, failure_class, before_state, after_state, changed_fields, safe_change_summary,
              transport_idempotency_fp::text AS transport_idempotency_fp, occurred_at = created_at AS times_equal
         FROM app.audit_events WHERE operation_id = ANY($1::text[]) ORDER BY id`,
      [[...operationIds]],
    )
  ).rows as RoleAuditRow[];
}

/**
 * Whether the Audit Event(s) of a Role Assignment (`target_ref`, the given `audit_result`) carry the very transaction timestamp
 * of the row's `granted_at` (a grant) or `revoked_at` (a deactivation): they were written in the transaction that wrote the row.
 */
export async function auditShareTransactionWithRow(
  admin: Client,
  assignmentRef: string,
  column: "granted_at" | "revoked_at",
  result = "COMMITTED",
): Promise<boolean> {
  const rows = (
    await admin.query(
      `SELECT (a.occurred_at = ra.${column}) AS same FROM app.audit_events a
         JOIN app.role_assignments ra ON ra.public_ref::text = a.target_ref
        WHERE a.target_ref = $1 AND a.audit_result = $2`,
      [assignmentRef, result],
    )
  ).rows as { same: boolean }[];
  return rows.length > 0 && rows.every((row) => row.same);
}

/** A replay record of an Operation (SPEC-100 §43.1): its result type and references; digests as hex. */
export interface RoleRecordRow {
  principal_profile_ref: string;
  key_digest: string;
  result_ref_type: string | null;
  result_refs: string[];
}

/** The replay records of `operationId`, oldest first, as the setup identity reads them. */
export async function roleRecords(admin: Client, operationId: string): Promise<RoleRecordRow[]> {
  return (
    await admin.query(
      `SELECT p.public_ref::text AS principal_profile_ref, encode(r.key_digest, 'hex') AS key_digest, r.result_ref_type,
              r.result_refs::text[] AS result_refs
         FROM app.idempotency_records r JOIN app.business_profiles p ON p.id = r.principal_profile_id
        WHERE r.operation_id = $1 ORDER BY r.id`,
      [operationId],
    )
  ).rows as RoleRecordRow[];
}

/**
 * An actor's Role is revoked from outside the API (no request, no Principal source involved): the administrator connection (or a
 * holder's own connection, inside its transaction) writes the REVOKED state the CHECK ck_role_assignments_revocation requires.
 */
export async function revokeDirectly(client: Client, assignmentId: string): Promise<void> {
  await client.query(
    "UPDATE app.role_assignments SET state = 'REVOKED', revoked_at = clock_timestamp() WHERE id = $1::bigint",
    [assignmentId],
  );
}

/** How many rows the three tables a mutation may write hold (a refusal leaves all three as they were). */
export async function roleWorldCounts(
  admin: Client,
): Promise<{ assignments: number; records: number; audits: number }> {
  const row = (
    await admin.query(
      `SELECT (SELECT count(*) FROM app.role_assignments)::int AS assignments,
              (SELECT count(*) FROM app.idempotency_records)::int AS records,
              (SELECT count(*) FROM app.audit_events)::int AS audits`,
    )
  ).rows[0] as { assignments: number; records: number; audits: number };
  return row;
}
