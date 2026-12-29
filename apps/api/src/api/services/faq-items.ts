// SPEC-110 §46 API-ADM-CNT-003 / 004 application service: the Administrator's FAQ reads. No hono, ApiFailure, routes,
// middleware or pagination here (DEV-DEP-001): the route handles the cursor, checks the response schema and maps the result to
// HTTP. The store is a structural port; this layer does not import db. The records have the wire keys, so the response schema
// checks the stored values as they were read (API-ADM-READ-004).
import type { ServiceResult } from "./result.ts";

export type FaqState = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export type FaqListItemRecord = {
  faq_ref: string;
  question: string;
  state: FaqState;
  sort_order: number;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or 'out-of-range' for a stored instant the wire cannot carry. */
  published_at: string | null;
  updated_at: string;
};
export type FaqDetailRecord = FaqListItemRecord & { answer: string };

export type FaqListFilter = { state?: FaqState | undefined };
export type FaqListPosition = { sortOrder: number; faqRef: string };

/** Port. Structurally satisfied by the @off-r39x/db repository. */
export interface FaqItemStore {
  list(
    filter: FaqListFilter,
    page: { after: FaqListPosition | undefined; limit: number },
  ): Promise<
    | {
        kind: "listed";
        items: FaqListItemRecord[];
        hasMore: boolean;
        /** The `limit + 1`-th row, read only to know there is more; null when there is none. */
        lookahead: FaqListItemRecord | null;
      }
    | { kind: "multiple_events" }
    | { kind: "unavailable" }
  >;
  read(
    faqRef: string,
  ): Promise<
    | { kind: "found"; faq: FaqDetailRecord }
    | { kind: "not_found" }
    | { kind: "multiple_events" }
    | { kind: "unavailable" }
  >;
}

/** `inconsistent`: two or more Events (API-ADM-READ-004 item 2), a 500. */
export type FaqReadResult<T> = ServiceResult<T> | { kind: "inconsistent" };

const temporary = { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" } as const;

export async function listFaqItems(
  store: FaqItemStore,
  input: { filter: FaqListFilter; after: FaqListPosition | undefined; limit: number },
): Promise<
  FaqReadResult<{
    items: FaqListItemRecord[];
    hasMore: boolean;
    lookahead: FaqListItemRecord | null;
  }>
> {
  const result = await store.list(input.filter, { after: input.after, limit: input.limit });
  if (result.kind === "unavailable") return temporary;
  if (result.kind === "multiple_events") return { kind: "inconsistent" };
  return {
    kind: "success",
    status: 200,
    data: { items: result.items, hasMore: result.hasMore, lookahead: result.lookahead },
  };
}

export async function readFaqItem(
  store: FaqItemStore,
  faqRef: string,
): Promise<FaqReadResult<FaqDetailRecord>> {
  const result = await store.read(faqRef);
  if (result.kind === "unavailable") return temporary;
  if (result.kind === "multiple_events") return { kind: "inconsistent" };
  if (result.kind === "not_found") return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
  return { kind: "success", status: 200, data: result.faq };
}
