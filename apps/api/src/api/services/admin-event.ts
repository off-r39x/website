// SPEC-110 §46 API-ADM-CNT-001 / 002, §41 API-ADM-READ-004, UCR-110-030: the Administrator's read and update of the Event. Who may
// call it is decided before these functions. This file must not import hono, routes/, middleware/ or respond.ts.
import { adminEventSchema } from "@off-r39x/api-contract";
import type { ServiceResult } from "./result.ts";

/** The eleven items as the store returns them; the response schema is what proves their form. */
export interface AdminEventRecord {
  event_ref: string;
  name: string;
  summary: string | null;
  starts_at: string | null;
  ends_at: string | null;
  venue_name: string | null;
  venue_details: string | null;
  access_information: string | null;
  participant_notices: string | null;
  business_timezone: string;
  updated_at: string;
}

export interface AdminEventUpdate {
  claim: {
    principalProfileRef: string;
    operationId: string;
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
  };
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
  /** Only the edit fields the request holds: null, the empty string and absence differ (SPEC-110 §8). */
  changes: Record<string, string | null>;
  /** Present only when the request holds `expected_updated_at`. */
  expectedUpdatedAt?: string;
}

export interface EventAdminStore {
  readForAdmin(): Promise<
    { kind: "found"; event: AdminEventRecord } | { kind: "none" | "multiple" | "unavailable" }
  >;
  update(
    input: AdminEventUpdate & { acceptsDetail: (event: AdminEventRecord) => boolean },
  ): Promise<
    | { status: "updated" | "unchanged" | "replay"; event: AdminEventRecord }
    | {
        status:
          | "reused"
          | "conflict"
          | "period_violation"
          | "none"
          | "multiple"
          | "stored_value_invalid"
          | "unavailable"
          | "commit_unknown";
      }
    | { status: "audit_write_failed"; failure: "temporary" | "unexpected" }
  >;
}

/**
 * `internal` and `stored_value_invalid` are 500s of the HTTP layer (API-ADM-READ-004). `audit_write_failed` is an Audit Event the
 * update could not insert (rolled back); the HTTP layer records the Audit persistence failure (SPEC-160 §36.1, §42).
 */
export type AdminEventResult =
  | ServiceResult<AdminEventRecord>
  | { kind: "internal" }
  | { kind: "stored_value_invalid" }
  | { kind: "audit_write_failed"; failure: "temporary" | "unexpected" };

// Asked by the store before the commit (API-ADM-READ-004): the response schema, nothing filled in or converted.
const acceptsDetail = (detail: AdminEventRecord): boolean =>
  adminEventSchema.safeParse(detail).success;

export async function readAdminEvent(store: EventAdminStore): Promise<AdminEventResult> {
  const result = await store.readForAdmin();
  switch (result.kind) {
    case "found":
      return { kind: "success", status: 200, data: result.event };
    case "none":
      return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
    case "multiple":
      return { kind: "internal" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  }
}

export async function updateAdminEvent(
  store: EventAdminStore,
  input: AdminEventUpdate,
): Promise<AdminEventResult> {
  const result = await store.update({ ...input, acceptsDetail });
  switch (result.status) {
    case "updated":
    case "unchanged":
    case "replay":
      return { kind: "success", status: 200, data: result.event };
    case "reused":
      return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
    case "conflict":
      return { kind: "rejected", code: "STATE_CONFLICT" };
    case "period_violation":
      return { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" };
    case "none":
      return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
    case "multiple":
      return { kind: "internal" };
    case "stored_value_invalid":
      return { kind: "stored_value_invalid" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "audit_write_failed":
      return { kind: "audit_write_failed", failure: result.failure };
  }
}
