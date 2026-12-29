// SPEC-110 §47.1 API-ADM-CNT-017 / 018 (§48.3.13, §12, §51), SPEC-100 §13.4 app.sponsor_logos (DB-SAL-002): the Administrator's
// reads of the Sponsor Logos. Each is ONE autocommit statement (no transaction, no lock, no write); who may read is decided by the
// Capability guard before this module is reached, so no statement has an actor parameter. Every Publication State is returned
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

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { timestampWireSql } from "../updated-at.ts";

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

const LIST_QUERY = "sponsor_logos.admin_list";
const DETAIL_QUERY = "sponsor_logos.admin_detail";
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
  };
}
