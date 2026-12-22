import type { Client } from "pg";
import { type Seeded, seedOwner } from "./owner-order-fixtures.ts";

// PR-L2-4a test harness for API-ADM-ROL-001 (SPEC-110 §48, §48.3.7, UCR-110-024; SPEC-100 app.role_assignments of migration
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
