// SPEC-100 §55, SPEC-110 §46: the reads of the FAQ administration (API-ADM-CNT-003 / 004), database work only. Each function is
// exactly one statement inside transaction(): the Event count and the rows come from the same snapshot, so they are mutually
// consistent, and transaction() retries 40001, 40P01 and 55P03 (SPEC-150 REL-DB-001, REL-DB-011).
// The "current Event" is the only Event there is: with no Event or with two or more, no row is selected.
// The list reads `limit + 1` rows to know `hasMore`, and the `limit + 1`-th row is returned as `lookahead` so that the route
// judges it too (it is a row read from the database, API-ADM-READ-004 item 1).
// Every Publication State is read. The two instants are returned as the wire text the statement makes ('out-of-range' for one the
// wire cannot carry), so the API's response schema sees what is stored (API-ADM-READ-004); nothing is converted or repaired here.
import type { Pool, QueryResultRow } from "pg";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import { transaction } from "../transaction.ts";
import { timestampWireSql, updatedAtWireSql } from "../updated-at.ts";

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
  };
}
