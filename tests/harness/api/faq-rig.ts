// Test double and rig for API-ADM-CNT-003 / 004 (PR-L2-5b-1, SPEC-110 §46, §46.1 item 9, §48.3.9, §12, §41 API-ADM-READ-004).
// Test only: a recording FAQ store with DI fault injection (FP.DB.INSIDE_STATEMENT is the SPEC-170 point; FAQ.* are this
// harness's own), the signed list cursor of the Operation and a createApp rig built on the owner Order rig
// (tests/harness/api/owner-order-detail.ts), as role-assignment-rig.ts does. Synthetic data only; nothing here is reachable
// from production code.
//
// The port is declared here, not imported, because the production type does not exist before PR-L2-5b-1 C3 / C4. The plan
// names the repository (`createFaqItemRepository`, functions `list` and `read`); this file names the arguments, the result
// words and the record fields. A record has the wire keys (snake_case), as the plan's "the detail is the same shape as the
// response" says, so the route and (PR-L2-5b-2) `acceptsDetail` check the same object. The app dependency is `faqItems`.
// The DB tests go through HTTP and depend only on the factory name and on these dependency names.
import { z } from "zod";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
import { createRecordingAuditWriteFailureMetrics } from "./audit-write-failure-metrics.ts";
import {
  type CapabilityDenialMode,
  createRecordingCapabilityDenialStore,
  type RecordingCapabilityDenialStore,
} from "./capability-denial-store.ts";
import {
  bearer,
  LIST_KEY,
  type OwnerOrderRig,
  ownerOrderRig,
  PROFILE_REF,
  ref,
} from "./owner-order-detail.ts";
import { type RolePrincipalKind, rolePrincipal } from "./role-assignment-rig.ts";

export { bearer, LIST_KEY, PROFILE_REF, type RolePrincipalKind, ref, rolePrincipal };

/** API-ADM-CNT-003 (SPEC-110 §46). */
export const FAQ_PATH = "/api/v1/admin/faqs";
export const faqListPath = (query = ""): string => `${FAQ_PATH}${query}`;
/** API-ADM-CNT-004. */
export const faqDetailPath = (faqRef: string, query = ""): string =>
  `${FAQ_PATH}/${faqRef}${query}`;
export const FAQ_DETAIL_TEMPLATE = `${FAQ_PATH}/:faq_ref`;

export const NIL_REF = "00000000-0000-0000-0000-000000000000";
export const MAX_REF = "ffffffff-ffff-ffff-ffff-ffffffffffff";

export type FaqState = "DRAFT" | "PUBLISHED" | "ARCHIVED";

/** A list item, on the wire and as the repository returns it. */
export interface FaqListItemRecord {
  faq_ref: string;
  question: string;
  state: FaqState;
  sort_order: number;
  published_at: string | null;
  updated_at: string;
}
/** The detail, on the wire and as the repository returns it. */
export interface FaqDetailRecord extends FaqListItemRecord {
  answer: string;
}

export const LIST_ITEM_KEYS = [
  "faq_ref",
  "published_at",
  "question",
  "sort_order",
  "state",
  "updated_at",
];
export const DETAIL_KEYS = [
  "answer",
  "faq_ref",
  "published_at",
  "question",
  "sort_order",
  "state",
  "updated_at",
];

/** A synthetic FAQ. `n` fixes the reference; the sort order is `n` unless given. */
export const faqRecord = (
  n: number,
  overrides: Partial<FaqDetailRecord> = {},
): FaqDetailRecord => ({
  faq_ref: ref(0xa00 + n),
  question: `合成の質問 ${n}`,
  answer: `合成の回答 ${n}`,
  state: "DRAFT",
  sort_order: n,
  published_at: null,
  updated_at: "2026-12-01T00:00:00.000Z",
  ...overrides,
});
/** The list item of a detail record (the question summary is `question` in full; no answer). */
export const listItemOf = ({ answer: _answer, ...item }: FaqDetailRecord): FaqListItemRecord =>
  item;
/** DRAFT / PUBLISHED / ARCHIVED, one of each, in list order. */
export const threeFaqs = (): FaqDetailRecord[] => [
  faqRecord(1),
  faqRecord(2, { state: "PUBLISHED", published_at: "2026-11-02T00:00:00.000Z" }),
  faqRecord(3, { state: "ARCHIVED", published_at: "2026-11-01T00:00:00.000Z" }),
];

export interface FaqListFilterLike {
  state?: FaqState | undefined;
}
export interface FaqListPageLike {
  after: { sortOrder: number; faqRef: string } | undefined;
  limit: number;
}
export type FaqListLike =
  | {
      kind: "listed";
      items: FaqListItemRecord[];
      hasMore: boolean;
      /** The `limit + 1`-th row, read only to know there is more; null when there is none. */
      lookahead: FaqListItemRecord | null;
    }
  | { kind: "multiple_events" }
  | { kind: "unavailable" };
export type FaqReadLike =
  | { kind: "found"; faq: FaqDetailRecord }
  | { kind: "not_found" }
  | { kind: "multiple_events" }
  | { kind: "unavailable" };

export type FaqFaultPoint = "FP.DB.INSIDE_STATEMENT" | "FAQ.STORE_THROWS" | "FAQ.STATEMENT_TIMEOUT";

export interface RecordingFaqItemStore {
  readonly listCalls: { filter: FaqListFilterLike; page: FaqListPageLike }[];
  readonly readCalls: string[];
  /**
   * By default the stored rows that match the state filter, ordered `sort_order` then `faq_ref` ascending, after
   * `page.after`, `limit` returned with `hasMore` and the `limit + 1`-th row as `lookahead`.
   */
  list(filter: FaqListFilterLike, page: FaqListPageLike): Promise<FaqListLike>;
  read(faqRef: string): Promise<FaqReadLike>;
  /** Makes `list` answer this whatever the input is (`undefined` restores the store behaviour). */
  setList(result: FaqListLike | undefined): void;
  setRead(result: FaqReadLike | undefined): void;
  inject(point: FaqFaultPoint | undefined): void;
}

export function createRecordingFaqItemStore(
  initial: FaqDetailRecord[] = [],
): RecordingFaqItemStore {
  const rows = initial.map((row) => structuredClone(row));
  let listResult: FaqListLike | undefined;
  let readResult: FaqReadLike | undefined;
  let fault: FaqFaultPoint | undefined;
  const listCalls: RecordingFaqItemStore["listCalls"] = [];
  const readCalls: string[] = [];
  const throwsIfInjected = () => {
    if (fault === "FAQ.STORE_THROWS") throw new Error("synthetic faq store failure");
    if (fault === "FAQ.STATEMENT_TIMEOUT")
      throw Object.assign(new Error("synthetic faq store failure"), { code: "57014" });
  };
  return {
    listCalls,
    readCalls,
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    setRead: (result) => {
      readResult = result === undefined ? undefined : structuredClone(result);
    },
    inject: (point) => {
      fault = point;
    },
    async list(filter, page) {
      listCalls.push(structuredClone({ filter, page }));
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (listResult !== undefined) return structuredClone(listResult);
      const after = page.after;
      const matched = rows
        .filter((row) => filter.state === undefined || row.state === filter.state)
        .filter(
          (row) =>
            after === undefined ||
            row.sort_order > after.sortOrder ||
            (row.sort_order === after.sortOrder && row.faq_ref > after.faqRef),
        )
        .sort((a, b) => a.sort_order - b.sort_order || (a.faq_ref < b.faq_ref ? -1 : 1));
      const next = matched[page.limit];
      return {
        kind: "listed",
        items: matched.slice(0, page.limit).map((row) => listItemOf(structuredClone(row))),
        hasMore: matched.length > page.limit,
        lookahead: next ? listItemOf(structuredClone(next)) : null,
      };
    },
    async read(faqRef) {
      readCalls.push(faqRef);
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (readResult !== undefined) return structuredClone(readResult);
      const found = rows.find((row) => row.faq_ref === faqRef);
      return found ? { kind: "found", faq: structuredClone(found) } : { kind: "not_found" };
    },
  };
}

// ---- The cursor of the Operation --------------------------------------------------------------------------------------

/** API-ADM-CNT-003: the one sort key is the integer `sort_order`; the Public Reference is the FAQ's. */
export const faqListCursor = defineListCursor({
  operationId: "API-ADM-CNT-003",
  keys: z.tuple([z.number().int()]),
});
/** The query values a cursor is bound to: the normalized filter only (API-QRY-005). */
export const faqListBinding = (query: { state?: FaqState } = {}) =>
  listCursorBinding({ limit: 30, ...query });
export const issueFaqCursor = (
  position: { sortOrder: number; faqRef: string },
  query: { state?: FaqState } = {},
  key: CursorKey = LIST_KEY,
): string =>
  faqListCursor.encode(
    key,
    { keys: [position.sortOrder], publicRef: position.faqRef },
    faqListBinding(query),
  );
export const openFaqCursor = (
  token: string,
  query: { state?: FaqState } = {},
  key: CursorKey = LIST_KEY,
): { sortOrder: number; faqRef: string } | undefined => {
  const result = faqListCursor.decode(key, token, faqListBinding(query));
  return result.ok
    ? { sortOrder: result.position.keys[0], faqRef: result.position.publicRef }
    : undefined;
};

// ---- The rig ----------------------------------------------------------------------------------------------------------

export interface FaqRigOptions {
  readonly store?: RecordingFaqItemStore;
  readonly principal?: () => PrincipalRecord;
  /** Pass no `faqItems` to createApp (fail closed). */
  readonly omitStore?: boolean;
  /** Pass no `capabilityDenials` to createApp (fail closed). */
  readonly omitDenials?: boolean;
  readonly omitCursorKey?: boolean;
  readonly denialMode?: CapabilityDenialMode;
}
export interface FaqRig extends Omit<OwnerOrderRig, "store" | "list" | "get"> {
  readonly faqs: RecordingFaqItemStore;
  readonly denials: RecordingCapabilityDenialStore;
  readonly auditWriteFailures: ReturnType<typeof createRecordingAuditWriteFailureMetrics>;
  listFaqs(query?: string, headers?: Record<string, string>): Promise<Response>;
  readFaq(faqRef: string, headers?: Record<string, string>): Promise<Response>;
}

export function faqRig(options: FaqRigOptions = {}): FaqRig {
  const faqs = options.store ?? createRecordingFaqItemStore(threeFaqs());
  const denials = createRecordingCapabilityDenialStore(options.denialMode);
  const auditWriteFailures = createRecordingAuditWriteFailureMetrics();
  const base = ownerOrderRig({
    principal: options.principal ?? (() => rolePrincipal("admin")),
    ...(options.omitCursorKey === undefined ? {} : { omitCursorKey: options.omitCursorKey }),
    dependencies: {
      ...(options.omitStore ? {} : { faqItems: faqs }),
      ...(options.omitDenials ? {} : { capabilityDenials: denials }),
      auditWriteFailures,
    },
  });
  return {
    ...base,
    faqs,
    denials,
    auditWriteFailures,
    listFaqs: (query = "", headers = bearer) => base.send(faqListPath(query), { headers }),
    readFaq: (faqRef, headers = bearer) => base.send(faqDetailPath(faqRef), { headers }),
  };
}
