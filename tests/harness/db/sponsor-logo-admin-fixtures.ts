import type { Client } from "pg";

// PR-L2-5d-1 test harness for API-ADM-CNT-017 / 018 (SPEC-110 §47.1, §48.3.13; SPEC-100 §13.4 app.sponsor_logos of migration
// 0003). Synthetic rows only (reserved host names, invented sponsor names), written by the setup identity (the administrator
// connection), which can fix `created_at` and `updated_at` to the microsecond; the repository under test runs as app_api_runtime.
// Administrators and Events are made with the helpers of the role and public-content harnesses; this file adds the Logo rows an
// administration read looks at, reads them back in the wire format independently of the code under test, and counts the rows a
// read must not create. Nothing here is reachable from production code (production-no-tests).

export type LogoStateName = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export interface LogoSeed {
  /** The Public Reference (lower-case canonical UUID). */
  ref: string;
  displayName?: string;
  imageUrl?: string;
  linkUrl?: string | null;
  sortOrder: number;
  state: LogoStateName;
  /** An instant with microseconds, UTC, `...Z`, or null. A PUBLISHED row needs one (ck_sponsor_logos_published_at). */
  publishedAt?: string | null;
  /** Instants with microseconds, UTC, `...Z` (the wire shows milliseconds; §10). */
  createdAt?: string;
  updatedAt?: string;
}

/** One Logo row written as the administrator connection; returns its Public Reference. */
export async function seedLogo(admin: Client, eventId: string, seed: LogoSeed): Promise<string> {
  const published =
    seed.publishedAt === undefined
      ? seed.state === "DRAFT"
        ? null
        : "2026-11-03T00:00:00.789123Z"
      : seed.publishedAt;
  await admin.query(
    `INSERT INTO app.sponsor_logos(public_ref, event_id, display_name, image_url, link_url, sort_order, state,
                                   published_at, created_at, updated_at)
     VALUES ($1::uuid, $2::bigint, $3, $4, $5, $6, $7, $8::timestamptz,
             coalesce($9::timestamptz, transaction_timestamp()), coalesce($10::timestamptz, transaction_timestamp()))`,
    [
      seed.ref,
      eventId,
      seed.displayName ?? `合成スポンサー ${seed.ref.slice(-3)}`,
      seed.imageUrl ?? `https://logos.example.com/${seed.ref.slice(-3)}.png`,
      seed.linkUrl === undefined ? `https://www.example.com/${seed.ref.slice(-3)}` : seed.linkUrl,
      seed.sortOrder,
      seed.state,
      published,
      seed.createdAt ?? null,
      seed.updatedAt ?? null,
    ],
  );
  return seed.ref;
}

/** A Logo as the database holds it, in the wire format (SPEC-110 §10: milliseconds, UTC, truncated, not rounded). */
export interface StoredLogo {
  ref: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
  state: LogoStateName;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Microseconds, UTC: the stored `updated_at` (for the cases that tell a millisecond from a microsecond). */
  updatedAtMicro: string;
}

const WIRE = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const MICRO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** Every Logo of the database, read back by the administrator in the wire format, in the order of `id`. */
export async function storedLogos(admin: Client): Promise<StoredLogo[]> {
  const rows = (
    await admin.query(
      `SELECT public_ref::text AS ref, display_name, image_url, link_url, sort_order, state,
              to_char(published_at AT TIME ZONE 'UTC', ${WIRE}) AS published_at,
              to_char(created_at AT TIME ZONE 'UTC', ${WIRE}) AS created_at,
              to_char(updated_at AT TIME ZONE 'UTC', ${WIRE}) AS updated_at,
              to_char(updated_at AT TIME ZONE 'UTC', ${MICRO}) AS updated_at_micro
         FROM app.sponsor_logos ORDER BY id`,
    )
  ).rows as {
    ref: string;
    display_name: string;
    image_url: string;
    link_url: string | null;
    sort_order: number;
    state: LogoStateName;
    published_at: string | null;
    created_at: string;
    updated_at: string;
    updated_at_micro: string;
  }[];
  return rows.map((row) => ({
    ref: row.ref,
    displayName: row.display_name,
    imageUrl: row.image_url,
    linkUrl: row.link_url,
    sortOrder: row.sort_order,
    state: row.state,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedAtMicro: row.updated_at_micro,
  }));
}

/** The §48.3.13 order: `sort_order ASC, public_ref ASC` (lower-case UUID text sorts as PostgreSQL's uuid does). */
export const expectedLogoOrder = (rows: readonly StoredLogo[]): StoredLogo[] =>
  [...rows].sort((a, b) =>
    a.sortOrder === b.sortOrder ? (a.ref < b.ref ? -1 : 1) : a.sortOrder - b.sortOrder,
  );

/** The wire detail (SPEC-110 §47.1, nine keys) of a stored row. */
export const wireLogo = (row: StoredLogo) => ({
  logo_ref: row.ref,
  display_name: row.displayName,
  image_url: row.imageUrl,
  link_url: row.linkUrl,
  sort_order: row.sortOrder,
  state: row.state,
  published_at: row.publishedAt,
  created_at: row.createdAt,
  updated_at: row.updatedAt,
});

/** How many rows the tables a read must not touch hold (a read leaves all of them as they were: OBS-AUD-013). */
export async function readSideCounts(
  admin: Client,
): Promise<{ logos: number; audits: number; records: number }> {
  return (
    await admin.query(
      `SELECT (SELECT count(*) FROM app.sponsor_logos)::int AS logos,
              (SELECT count(*) FROM app.audit_events)::int AS audits,
              (SELECT count(*) FROM app.idempotency_records)::int AS records`,
    )
  ).rows[0] as { logos: number; audits: number; records: number };
}
