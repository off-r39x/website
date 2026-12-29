// SPEC-110 §47.1 API-ADM-CNT-017 to 021 application service: the Administrator's reads, creation, edit and publication command
// of the Sponsor Logos.
// No hono, ApiFailure, routes, middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor and maps the
// result to HTTP, this layer passes the input, supplies the allowed origin check and the response schema check, and builds the
// wire DTO. The store is a structural port; this layer does not import db. Who may call is decided by the Capability guard before
// these functions. The Capability denial Audit is not here: it is the shared `capabilityDenials` store of the guard (SPEC-160 §36.3).
import {
  adminSponsorLogoDetailSchema,
  type SponsorLogoPublicationRequest,
  sponsorLogoCreateRequestSchema,
} from "@off-r39x/api-contract";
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

export type SponsorLogoImageCheck = "ok" | "origin" | "misconfigured";

interface SponsorLogoMutation {
  claim: {
    principalProfileRef: string;
    operationId: string;
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
  };
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
}

export interface SponsorLogoCreate extends SponsorLogoMutation {
  /** The validated and trimmed values; an omitted `linkUrl` is null and an omitted `sortOrder` 0. */
  values: {
    displayName: string;
    imageUrl: string;
    linkUrl?: string | null;
    sortOrder?: number;
  };
}

export interface SponsorLogoUpdate extends SponsorLogoMutation {
  logoRef: string;
  /** Only the edit fields the request holds (`linkUrl: null` clears the link). */
  changes: {
    displayName?: string;
    imageUrl?: string;
    linkUrl?: string | null;
    sortOrder?: number;
  };
  expectedUpdatedAt: string;
}

export interface SponsorLogoPublication extends SponsorLogoMutation {
  logoRef: string;
  action: SponsorLogoPublicationRequest["action"];
  expectedUpdatedAt: string;
}

interface SponsorLogoChecks {
  checkImageOrigin: (imageUrl: string) => SponsorLogoImageCheck;
  acceptsDetail: (logo: SponsorLogoAdminRecord) => boolean;
}

type SponsorLogoWriteRefusal =
  | "reused"
  | "origin"
  | "misconfigured"
  | "stored_value_invalid"
  | "unavailable"
  | "commit_unknown";
type SponsorLogoAuditWriteFailure = {
  status: "audit_write_failed";
  failure: "temporary" | "unexpected";
};

/** Port of the writes, structurally satisfied by the @off-r39x/db repository. */
export interface SponsorLogoAdminWriteStore {
  create(
    input: SponsorLogoMutation &
      SponsorLogoChecks & { values: Required<SponsorLogoCreate["values"]> },
  ): Promise<
    | { status: "created" | "replay"; logo: SponsorLogoAdminRecord }
    | { status: SponsorLogoWriteRefusal | "no_event" | "multiple_events" }
    | SponsorLogoAuditWriteFailure
  >;
  update(
    input: SponsorLogoUpdate & SponsorLogoChecks,
  ): Promise<
    | { status: "updated" | "unchanged" | "replay"; logo: SponsorLogoAdminRecord }
    | { status: SponsorLogoWriteRefusal | "not_found" | "conflict" }
    | SponsorLogoAuditWriteFailure
  >;
  changePublication(
    input: SponsorLogoPublication &
      SponsorLogoChecks & {
        acceptsPublishedValues: (logo: SponsorLogoAdminRecord) => boolean;
      },
  ): Promise<
    | { status: "changed" | "replay"; logo: SponsorLogoAdminRecord }
    | { status: SponsorLogoWriteRefusal | "not_found" | "conflict" | "not_publishable" }
    | SponsorLogoAuditWriteFailure
  >;
}

/** What the app needs of the Sponsor Logo repository. */
export type SponsorLogoAdminStore = SponsorLogoAdminReadStore & SponsorLogoAdminWriteStore;

/**
 * `multiple_events` and `stored_value_invalid` are 500s of the HTTP layer (API-ADM-READ-004). `audit_write_failed` is an Audit
 * Event the change could not insert (rolled back); the HTTP layer records the Audit persistence failure (SPEC-160 §36.1, §42).
 */
export type SponsorLogoMutationResult =
  | ServiceResult<SponsorLogoAdminRecord>
  | { kind: "multiple_events" }
  | { kind: "stored_value_invalid" }
  | { kind: "audit_write_failed"; failure: "temporary" | "unexpected" };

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

// SEC-WEB-026 / SPEC-180 §13.2: an exact origin match against the environment's allowlist; absent is an invalid setting. The URL
// is never fetched.
const checksOf = (imageOrigins: readonly string[] | undefined): SponsorLogoChecks => ({
  checkImageOrigin: (imageUrl) => {
    if (imageOrigins === undefined) return "misconfigured";
    let origin: string;
    try {
      origin = new URL(imageUrl).origin;
    } catch {
      return "origin";
    }
    return imageOrigins.includes(origin) ? "ok" : "origin";
  },
  // Asked by the store before the commit (API-ADM-READ-004): the response schema, nothing filled in or converted.
  acceptsDetail: (logo) =>
    adminSponsorLogoDetailSchema.safeParse(sponsorLogoDetailOf(logo)).success,
});

// SPEC-110 §47.1 "Ordering" (PUBLISH): are the stored values ones the Input rules accept as they are? The create schema holds
// those rules; it trims, so a stored value with spaces around it is refused first.
const acceptsPublishedValues = (logo: SponsorLogoAdminRecord): boolean =>
  [logo.displayName, logo.imageUrl, logo.linkUrl].every(
    (value) => value === null || value === value.trim(),
  ) &&
  sponsorLogoCreateRequestSchema.safeParse({
    display_name: logo.displayName,
    image_url: logo.imageUrl,
    link_url: logo.linkUrl,
  }).success;

function refusalOf(
  status:
    | SponsorLogoWriteRefusal
    | "no_event"
    | "multiple_events"
    | "not_found"
    | "conflict"
    | "not_publishable",
): SponsorLogoMutationResult {
  switch (status) {
    case "reused":
      return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
    case "no_event":
    case "conflict":
      return { kind: "rejected", code: "STATE_CONFLICT" };
    case "not_found":
      return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
    case "not_publishable":
    case "origin":
      return { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" };
    case "misconfigured":
      return { kind: "temporary", code: "TEMPORARY_UNAVAILABLE" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "multiple_events":
      return { kind: "multiple_events" };
    case "stored_value_invalid":
      return { kind: "stored_value_invalid" };
  }
}

/** API-ADM-CNT-019. */
export async function createSponsorLogo(
  store: SponsorLogoAdminWriteStore,
  imageOrigins: readonly string[] | undefined,
  input: SponsorLogoCreate,
): Promise<SponsorLogoMutationResult> {
  const { linkUrl = null, sortOrder = 0 } = input.values;
  const result = await store.create({
    ...input,
    values: { ...input.values, linkUrl, sortOrder },
    ...checksOf(imageOrigins),
  });
  switch (result.status) {
    case "created":
      return { kind: "success", status: 201, data: result.logo };
    case "replay":
      return { kind: "success", status: 200, data: result.logo };
    case "audit_write_failed":
      return { kind: "audit_write_failed", failure: result.failure };
    default:
      return refusalOf(result.status);
  }
}

/** API-ADM-CNT-020. */
export async function updateSponsorLogo(
  store: SponsorLogoAdminWriteStore,
  imageOrigins: readonly string[] | undefined,
  input: SponsorLogoUpdate,
): Promise<SponsorLogoMutationResult> {
  const result = await store.update({ ...input, ...checksOf(imageOrigins) });
  switch (result.status) {
    case "updated":
    case "unchanged":
    case "replay":
      return { kind: "success", status: 200, data: result.logo };
    case "audit_write_failed":
      return { kind: "audit_write_failed", failure: result.failure };
    default:
      return refusalOf(result.status);
  }
}

/** API-ADM-CNT-021. */
export async function changeSponsorLogoPublication(
  store: SponsorLogoAdminWriteStore,
  imageOrigins: readonly string[] | undefined,
  input: SponsorLogoPublication,
): Promise<SponsorLogoMutationResult> {
  const result = await store.changePublication({
    ...input,
    ...checksOf(imageOrigins),
    acceptsPublishedValues,
  });
  switch (result.status) {
    case "changed":
    case "replay":
      return { kind: "success", status: 200, data: result.logo };
    case "audit_write_failed":
      return { kind: "audit_write_failed", failure: result.failure };
    default:
      return refusalOf(result.status);
  }
}
