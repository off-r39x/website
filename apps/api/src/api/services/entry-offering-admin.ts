// SPEC-110 §48.1 API-ADM-ENT-SALES-001 / 002 / 003 application service: the Administrator's list, detail and update of an Entry Ticket
// Offering. No hono, ApiFailure, routes, middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor and maps
// the result to HTTP. The store is a structural port (this layer does not import db). Who may call is decided before this function
// (the guard); the lock, the freshness check, the period / capacity / currency judgement and the write are the store's one transaction
// (SPEC-110 §48.1). A 409 / 422 after authorization is audited here, after that transaction ended, in the store's own short transaction
// (SPEC-160 §36.3, UCR-160-008): whether that succeeded changes nothing about the answer, only a flag the route turns into a log event.
import { entryOfferingListResponseSchema, expectedUpdatedAtSchema } from "@off-r39x/api-contract";
import type { ServiceResult } from "./result.ts";

export type SaleControlState = "ENABLED" | "SUSPENDED";
export type EntrySalesOperationId =
  | "API-ADM-ENT-SALES-001"
  | "API-ADM-ENT-SALES-002"
  | "API-ADM-ENT-SALES-003";
export type EntrySalesDenialReasonCode =
  | "STATE_CONFLICT"
  | "DOMAIN_RULE_VIOLATION"
  | "CAPABILITY_DENIED";

/** An Offering as the store returns it (the detail; the list item is a subset). */
export type EntryOfferingRecord = {
  offeringRef: string;
  name: string;
  description: string | null;
  /** The decimal text of `unit_amount`. */
  unitAmount: string;
  currency: string;
  /** Milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: SaleControlState;
  salesCapacity: number;
  heldQuantity: number;
  committedQuantity: number;
  purchaseLimit: number;
  checkinOpensAt: string | null;
  checkinClosesAt: string | null;
  updatedAt: string;
  /** Microseconds, `YYYY-MM-DDTHH:mm:ss.ffffffZ` of `created_at`: the position of the next page. */
  sortKey: string;
};

export type EntryOfferingListFilter = { saleControlState?: SaleControlState | undefined };
export type EntryOfferingListPosition = { createdAt: string; offeringRef: string };

/** The digests of the request (never the raw key). */
export type EntrySalesClaim = {
  readonly principalProfileRef: string;
  readonly operationId: string;
  readonly keyDigest: Uint8Array;
  readonly requestDigest: Uint8Array;
};
/** The fields of the body that are present, as the Zod-validated values (name trimmed). Absent fields are absent keys. */
export type EntryOfferingChanges = {
  name?: string;
  description?: string | null;
  unitAmount?: number;
  currency?: string;
  salesStartsAt?: string;
  salesEndsAt?: string;
  saleControlState?: SaleControlState;
  salesCapacity?: number;
  purchaseLimit?: number;
  checkinOpensAt?: string | null;
  checkinClosesAt?: string | null;
};
export type EntrySalesCounters = {
  salesCapacityBefore: number;
  salesCapacityAfter: number;
  heldQuantity: number;
  committedQuantity: number;
};
export type EntryOfferingStoreUpdateInput = {
  claim: EntrySalesClaim;
  actorProfileRef: string;
  offeringRef: string;
  changes: EntryOfferingChanges;
  expectedUpdatedAt: string | undefined;
  audit: { requestId: string; operationExecutionId: string };
  /** Asked before the COMMIT about the row read back; false rolls the whole update back. */
  respondable: (offering: EntryOfferingRecord) => boolean;
};
export type EntrySalesDenialStoreInput = {
  operationId: EntrySalesOperationId;
  requestId: string;
  operationExecutionId: string;
  actorType: "ADMINISTRATOR" | "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  effectiveRole: "ADMINISTRATOR" | null;
  reasonCode: EntrySalesDenialReasonCode;
  targetRef: string | null;
  summary: EntrySalesCounters | null;
};

/** Port. Structurally satisfied by the @off-r39x/db Entry Ticket Offering admin repository. */
export interface EntryOfferingAdminStore {
  list(
    filter: EntryOfferingListFilter,
    page: { after: EntryOfferingListPosition | undefined; limit: number },
  ): Promise<
    | { kind: "listed"; offerings: readonly EntryOfferingRecord[]; hasMore: boolean }
    | { kind: "unavailable" }
  >;
  read(
    offeringRef: string,
  ): Promise<
    | { kind: "found"; offering: EntryOfferingRecord }
    | { kind: "not_found" }
    | { kind: "unavailable" }
  >;
  update(input: EntryOfferingStoreUpdateInput): Promise<
    | { status: "updated" | "noop" | "replay"; offering: EntryOfferingRecord }
    | {
        status: "rule_violation";
        rule: "period" | "capacity" | "currency";
        counters: EntrySalesCounters;
      }
    | { status: "reused" | "not_found" | "stale" | "commit_unknown" | "unavailable" }
  >;
  recordDenial(
    input: EntrySalesDenialStoreInput,
  ): Promise<{ status: "written" } | { status: "failed"; failure: "temporary" | "unexpected" }>;
}

/** The list item (SPEC-110 §48.1, UCR-110-028: ten keys), built field by field. Unvalidated: the route checks the schema (DEV-API-003). */
export function entryOfferingItemOf(row: EntryOfferingRecord): Record<string, unknown> {
  return {
    offering_ref: row.offeringRef,
    name: row.name,
    unit_price: { amount: row.unitAmount, currency: row.currency },
    sales_starts_at: row.salesStartsAt,
    sales_ends_at: row.salesEndsAt,
    sale_control_state: row.saleControlState,
    sales_capacity: row.salesCapacity,
    held_quantity: row.heldQuantity,
    committed_quantity: row.committedQuantity,
    purchase_limit: row.purchaseLimit,
  };
}

/** The detail (fourteen keys), built field by field; no Internal ID, Event ID or `created_at`. */
export function entryOfferingDetailOf(row: EntryOfferingRecord): Record<string, unknown> {
  return {
    ...entryOfferingItemOf(row),
    description: row.description,
    checkin_opens_at: row.checkinOpensAt,
    checkin_closes_at: row.checkinClosesAt,
    updated_at: row.updatedAt,
  };
}

/**
 * Whether the row passes the response schema of API-ADM-ENT-SALES-003 (DEV-API-003). The detail schema is internal to the contract
 * package, so it is judged by its exported parts: the ten item keys and their consistency by the list schema (a list of this one
 * item), the three further instants by the instant schema the detail uses. `description` is `string | null` by type. The route still
 * validates the response with the detail schema.
 */
function isRespondableOffering(row: EntryOfferingRecord): boolean {
  const list = { items: [entryOfferingItemOf(row)], page: { next_cursor: null, has_more: false } };
  return (
    entryOfferingListResponseSchema.safeParse(list).success &&
    [row.checkinOpensAt, row.checkinClosesAt, row.updatedAt].every(
      (instant) => instant === null || expectedUpdatedAtSchema.safeParse(instant).success,
    )
  );
}

/** Null when the denial Audit Event was written, else why not (SPEC-160 section 15: a temporary failure is classified). */
export type DenialFailure = null | "temporary" | "unexpected";

/** Never throws: a failure of the denial Audit Event is its class; an exception is `unexpected`. */
export async function recordEntrySalesDenial(
  store: Pick<EntryOfferingAdminStore, "recordDenial">,
  input: EntrySalesDenialStoreInput,
): Promise<DenialFailure> {
  try {
    const result = await store.recordDenial(input);
    return result.status === "written" ? null : result.failure;
  } catch {
    return "unexpected";
  }
}

/**
 * The result is the unvalidated item DTOs and the position after the last one (null when there is no next page); the route signs the
 * cursor and checks the response against the schema. Who may call it is decided before this function.
 */
export async function listEntryOfferingsForAdmin(
  store: EntryOfferingAdminStore,
  input: {
    filter: EntryOfferingListFilter;
    after: EntryOfferingListPosition | undefined;
    limit: number;
  },
): Promise<ServiceResult<{ items: unknown[]; next: EntryOfferingListPosition | null }>> {
  const result = await store.list(input.filter, { after: input.after, limit: input.limit });
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  const last = result.offerings.at(-1);
  return {
    kind: "success",
    status: 200,
    data: {
      items: result.offerings.map(entryOfferingItemOf),
      next:
        result.hasMore && last ? { createdAt: last.sortKey, offeringRef: last.offeringRef } : null,
    },
  };
}

/** API-ADM-ENT-SALES-002. */
export async function readEntryOfferingForAdmin(
  store: EntryOfferingAdminStore,
  offeringRef: string,
): Promise<ServiceResult<Record<string, unknown>>> {
  const result = await store.read(offeringRef);
  switch (result.kind) {
    case "found":
      return { kind: "success", status: 200, data: entryOfferingDetailOf(result.offering) };
    case "not_found":
      return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  }
}

/**
 * What the update answers: a `ServiceResult` (a success with the detail, a refusal that is not audited, a temporary failure, an
 * unknown outcome) or a `denied` refusal after the guard (409 STATE_CONFLICT, 422 DOMAIN_RULE_VIOLATION), whose denial Audit Event
 * has been tried. `denialFailure` is null when it was written, else the class of the failure (the answer is unchanged).
 */
export type EntryOfferingUpdateOutcome =
  | ServiceResult<Record<string, unknown>>
  | {
      kind: "denied";
      code: "STATE_CONFLICT" | "DOMAIN_RULE_VIOLATION";
      denialFailure: DenialFailure;
    };

/** API-ADM-ENT-SALES-003. */
export async function updateEntryOffering(
  store: EntryOfferingAdminStore,
  input: {
    claim: EntrySalesClaim;
    actor: { profileRef: string; requestId: string; operationExecutionId: string };
    offeringRef: string;
    changes: EntryOfferingChanges;
    expectedUpdatedAt: string | undefined;
  },
): Promise<EntryOfferingUpdateOutcome> {
  const audit = {
    requestId: input.actor.requestId,
    operationExecutionId: input.actor.operationExecutionId,
  };
  const result = await store.update({
    claim: input.claim,
    actorProfileRef: input.actor.profileRef,
    offeringRef: input.offeringRef,
    changes: input.changes,
    expectedUpdatedAt: input.expectedUpdatedAt,
    audit,
    respondable: isRespondableOffering,
  });
  const denial = {
    ...audit,
    operationId: "API-ADM-ENT-SALES-003",
    actorType: "ADMINISTRATOR",
    actorProfileRef: input.actor.profileRef,
    effectiveRole: "ADMINISTRATOR",
    targetRef: input.offeringRef,
  } as const;
  switch (result.status) {
    case "updated":
    case "noop":
    case "replay":
      return { kind: "success", status: 200, data: entryOfferingDetailOf(result.offering) };
    case "reused":
      return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
    case "not_found":
      return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "stale":
      return {
        kind: "denied",
        code: "STATE_CONFLICT",
        denialFailure: await recordEntrySalesDenial(store, {
          ...denial,
          reasonCode: "STATE_CONFLICT",
          summary: null,
        }),
      };
    case "rule_violation":
      return {
        kind: "denied",
        code: "DOMAIN_RULE_VIOLATION",
        denialFailure: await recordEntrySalesDenial(store, {
          ...denial,
          reasonCode: "DOMAIN_RULE_VIOLATION",
          // Only a capacity refusal carries the safe counters (UCR-160-008 (3)).
          summary: result.rule === "capacity" ? result.counters : null,
        }),
      };
  }
}
