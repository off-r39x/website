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

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { timestampMicrosecondSql, timestampWireSql, updatedAtWireSql } from "../updated-at.ts";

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

const itemOf = (row: Omit<ListStatementRow, "sort_key">, announcementRef: string) => ({
  announcementRef,
  title: row.title,
  state: row.state,
  publishedAt: row.published_at,
  updatedAt: row.updated_at,
});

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
  };
}
