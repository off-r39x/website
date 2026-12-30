// SPEC-110 §46 API-ADM-CNT-003 to 008 and 015 application service: the Administrator's FAQ reads, create, update, publish,
// archive and restore-draft. No hono, ApiFailure, routes,
// middleware or pagination here (DEV-DEP-001): the route handles the cursor, checks the response schema and maps the result to
// HTTP. The store is a structural port; this layer does not import db. The records have the wire keys, so the response schema
// checks the stored values as they were read (API-ADM-READ-004). A mutation hands the store `acceptsDetail`, the response schema
// the store asks before it commits.
import { adminFaqDetailSchema } from "@off-r39x/api-contract";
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

export type FaqClaim = {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
};
type MutationContext = {
  claim: FaqClaim;
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
};
export type FaqCreateCommand = MutationContext & { question: string; answer: string };
export type FaqUpdateCommand = MutationContext & {
  faqRef: string;
  changes: { question?: string; answer?: string; sort_order?: number };
  expectedUpdatedAt: string;
};
export type FaqPublicationCommandInput = MutationContext & {
  faqRef: string;
  command: "publish" | "archive" | "restore-draft";
  /** The `expected_updated_at` as received. */
  expectedUpdatedAt: string;
};
type AcceptsDetail = (detail: FaqDetailRecord) => boolean;
type AuditWriteFailed = { status: "audit_write_failed"; failure: "temporary" | "unexpected" };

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
  create(input: FaqCreateCommand & { acceptsDetail: AcceptsDetail }): Promise<
    | { status: "created" | "replay"; faq: FaqDetailRecord }
    | {
        status:
          | "reused"
          | "state_conflict"
          | "internal"
          | "stored_value_invalid"
          | "commit_unknown"
          | "unavailable";
      }
    | AuditWriteFailed
  >;
  update(input: FaqUpdateCommand & { acceptsDetail: AcceptsDetail }): Promise<
    | { status: "updated" | "unchanged" | "replay"; faq: FaqDetailRecord }
    | {
        status:
          | "reused"
          | "not_found"
          | "state_conflict"
          | "stored_value_invalid"
          | "commit_unknown"
          | "unavailable";
      }
    | AuditWriteFailed
  >;
  changePublication(input: FaqPublicationCommandInput & { acceptsDetail: AcceptsDetail }): Promise<
    | { status: "transitioned" | "unchanged" | "replay"; faq: FaqDetailRecord }
    | {
        status:
          | "reused"
          | "not_found"
          | "state_conflict"
          | "stored_value_invalid"
          | "commit_unknown"
          | "unavailable";
      }
    | AuditWriteFailed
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

export type FaqMutationResult =
  /** `created` is true only for a first create (201); an update, a command and a replay are 200. */
  | { kind: "success"; created: boolean; data: FaqDetailRecord }
  | {
      kind:
        | "reused"
        | "not_found"
        | "state_conflict"
        | "internal"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | { kind: "audit_write_failed"; failure: "temporary" | "unexpected" };

// SPEC-110 §41 API-ADM-READ-004: true or false only; no value is completed or changed.
const acceptsDetail: AcceptsDetail = (detail) => adminFaqDetailSchema.safeParse(detail).success;

type StoreResult =
  | Awaited<ReturnType<FaqItemStore["create"]>>
  | Awaited<ReturnType<FaqItemStore["update"]>>
  | Awaited<ReturnType<FaqItemStore["changePublication"]>>;

function mutationResultOf(result: StoreResult): FaqMutationResult {
  switch (result.status) {
    case "created":
    case "updated":
    case "unchanged":
    case "transitioned":
    case "replay":
      return { kind: "success", created: result.status === "created", data: result.faq };
    case "audit_write_failed":
      return { kind: "audit_write_failed", failure: result.failure };
    default:
      return { kind: result.status };
  }
}

export async function createFaqItem(
  store: FaqItemStore,
  command: FaqCreateCommand,
): Promise<FaqMutationResult> {
  return mutationResultOf(await store.create({ ...command, acceptsDetail }));
}

export async function updateFaqItem(
  store: FaqItemStore,
  command: FaqUpdateCommand,
): Promise<FaqMutationResult> {
  return mutationResultOf(await store.update({ ...command, acceptsDetail }));
}

export async function changeFaqItemPublication(
  store: FaqItemStore,
  command: FaqPublicationCommandInput,
): Promise<FaqMutationResult> {
  return mutationResultOf(await store.changePublication({ ...command, acceptsDetail }));
}
