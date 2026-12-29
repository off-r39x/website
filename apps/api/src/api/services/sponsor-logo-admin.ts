// SPEC-110 §47.1 API-ADM-CNT-017 / 018 application service: the Administrator's reads of the Sponsor Logos. No hono, ApiFailure,
// routes, middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor and maps the result to HTTP, this
// layer passes the filter and the position and builds the wire DTO. The store is a structural port; this layer does not import db.
// Who may read is decided by the Capability guard before these functions. Writing and the Capability denial Audit are not here:
// the denial is the shared `capabilityDenials` store of the guard (SPEC-160 §36.3).
import type { ServiceResult } from "./result.ts";

export type SponsorLogoAdminRecord = {
  logoRef: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
  state: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  /** Milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`, or null until the Logo was published once. */
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SponsorLogoAdminListFilter = {
  state?: "DRAFT" | "PUBLISHED" | "ARCHIVED" | undefined;
};

export type SponsorLogoAdminListPosition = { sortOrder: number; logoRef: string };

/** Port. Structurally satisfied by the @off-r39x/db repository, which reads `limit + 1` rows. */
export interface SponsorLogoAdminReadStore {
  list(
    filter: SponsorLogoAdminListFilter,
    page: { after: SponsorLogoAdminListPosition | undefined; limit: number },
  ): Promise<
    | {
        kind: "listed";
        logos: readonly SponsorLogoAdminRecord[];
        hasMore: boolean;
        /** The `limit + 1`-th row, read only to know there is more; null when there is none. */
        lookahead: SponsorLogoAdminRecord | null;
      }
    | { kind: "unavailable" }
    /** Two or more Events: no scope to list (never a guess). */
    | { kind: "multiple_events" }
  >;
  detail(logoRef: string): Promise<
    | { kind: "found"; logo: SponsorLogoAdminRecord }
    | { kind: "not_found" }
    | { kind: "unavailable" }
    /** Two or more Events: no row is chosen (API-ADM-READ-004). */
    | { kind: "multiple_events" }
  >;
}

/** What the app needs of the Sponsor Logo repository (PR-L2-5d-1: the reads; the writes are added by the later PRs). */
export type SponsorLogoAdminStore = SponsorLogoAdminReadStore;

/** The Sponsor Logo detail (SPEC-110 §47.1): the nine keys, built field by field. */
export function sponsorLogoDetailOf(row: SponsorLogoAdminRecord): Record<string, unknown> {
  return {
    logo_ref: row.logoRef,
    display_name: row.displayName,
    image_url: row.imageUrl,
    link_url: row.linkUrl,
    sort_order: row.sortOrder,
    state: row.state,
    published_at: row.publishedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export type SponsorLogoReadResult<T> =
  | ServiceResult<T>
  /** The Event scope is ambiguous (two or more Events): a producer-side defect, answered 500. */
  | { kind: "multiple_events" };

/**
 * The result is the unvalidated item DTOs, the position after the last one (null when there is no next page) and the unvalidated
 * DTO of the row read after the page (null when there is none); the route signs the cursor and checks the response and that row
 * against the schema (DEV-API-003, API-ADM-READ-004 1: every row read from the database).
 */
export async function listSponsorLogos(
  store: SponsorLogoAdminReadStore,
  input: {
    filter: SponsorLogoAdminListFilter;
    after: SponsorLogoAdminListPosition | undefined;
    limit: number;
  },
): Promise<
  SponsorLogoReadResult<{
    items: unknown[];
    next: SponsorLogoAdminListPosition | null;
    lookahead: unknown | null;
  }>
> {
  const result = await store.list(input.filter, { after: input.after, limit: input.limit });
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  if (result.kind === "multiple_events") return { kind: "multiple_events" };
  const last = result.logos.at(-1);
  return {
    kind: "success",
    status: 200,
    data: {
      items: result.logos.map(sponsorLogoDetailOf),
      next: result.hasMore && last ? { sortOrder: last.sortOrder, logoRef: last.logoRef } : null,
      lookahead: result.lookahead === null ? null : sponsorLogoDetailOf(result.lookahead),
    },
  };
}

/** One Sponsor Logo by its lower-case Public Reference, whatever its Publication State. */
export async function readSponsorLogo(
  store: SponsorLogoAdminReadStore,
  logoRef: string,
): Promise<SponsorLogoReadResult<unknown>> {
  const result = await store.detail(logoRef);
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  if (result.kind === "multiple_events") return { kind: "multiple_events" };
  if (result.kind === "not_found") return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
  return { kind: "success", status: 200, data: sponsorLogoDetailOf(result.logo) };
}
