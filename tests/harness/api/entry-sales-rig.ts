// Test double and rig for API-ADM-ENT-SALES-001 / 002 / 003 (PR-L2-6, SPEC-110 §48.1, §48.3.11, §12, §18.1, §24.1, UCR-110-028, SPEC-160
// §35 / §37, UCR-160-008). Test only: a recording Entry Ticket Offering admin store, its DI fault injection (SPEC-170 TST-FLT: FP.DB.*;
// SALES.* are this harness's own injection points, not SPEC-170 Fault Points), the signed list cursor of the list Operation, and
// createApp rigs built on the owner Order rig (tests/harness/api/owner-order-detail.ts): one on the recording store (no database) and
// one on a real repository (the DB tests). Synthetic data only; nothing here is reachable from production code.
//
// The store contract below is declared by PR-L2-6 C1 from the plan's repository section (C3: `createEntryOfferingAdminRepository(pool)`
// with `list(filter, page)`, `read(offeringRef)`, `update(input)` and `recordDenial(input)`): the plan names the functions and the
// result words (`updated`, `noop`, `replay`, `reused`, `not_found`, `stale`, `rule_violation`, `commit_unknown`, `unavailable`;
// `written` / `failed`), this file names the fields (camelCase, as the other repositories do). The ports are declared here, not
// imported, because the production types do not exist before C3 / C4; C3 / C4 follow these names. The app dependency name is
// `entryOfferingsAdmin` (plan C4). The DB tests that go through HTTP do not depend on the field names; the repository-level cases
// (TC-DB-008-003, TC-OBS-AUD-012-002, TC-API-ADM-ENT-SALES-003-012 / 016) do, through `updateInput` / `denialInput`.
import { expect } from "vitest";
import { z } from "zod";
import { createApp } from "../../../apps/api/src/api/app.ts";
import { keyDigest, requestDigest } from "../../../apps/api/src/api/middleware/idempotency.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type { PrincipalStore, TokenVerifier } from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createTestRateLimit, peer } from "../rate-limit/api.ts";
import type { RecordingAuditWriteFailureMetrics } from "./audit-write-failure-metrics.ts";
import {
  API,
  bearer,
  LIST_KEY,
  MICRO_UTC,
  type OwnerOrderRig,
  ownerOrderRig,
  PROFILE_REF,
  ref,
  sortKeyOf,
  WEB,
} from "./owner-order-detail.ts";
import {
  auditWriteFailures,
  capabilityDenials,
  isUuidText,
  KEY,
  mutationHeaders,
  OTHER_KEY,
  type RolePrincipalKind,
  rolePrincipal,
} from "./role-assignment-rig.ts";

export {
  auditWriteFailures,
  bearer,
  capabilityDenials,
  isUuidText,
  KEY,
  LIST_KEY,
  MICRO_UTC,
  mutationHeaders,
  OTHER_KEY,
  PROFILE_REF,
  type RolePrincipalKind,
  ref,
  rolePrincipal,
  sortKeyOf,
};

export const SALES_PATH = "/api/v1/admin/entry-offerings";
export const salesPath = (query = ""): string => `${SALES_PATH}${query}`;
export const offeringPath = (offeringRef: string, query = ""): string =>
  `${SALES_PATH}/${offeringRef}${query}`;
/** The Offering the rig names by default. */
export const OFFERING_REF = ref(0x6a1);
export const OTHER_OFFERING_REF = ref(0x6a2);

export type SaleControlStateLike = "ENABLED" | "SUSPENDED";

/** An Offering as the repository returns it (the detail of API-ADM-ENT-SALES-002; the list item is a subset). */
export interface EntryOfferingRowLike {
  offeringRef: string;
  name: string;
  description: string | null;
  /** The decimal text of `unit_amount` (bigint column): `unit_price.amount` on the wire. */
  unitAmount: string;
  currency: string;
  /** Milliseconds, UTC, `...Z` (SPEC-110 §10). */
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: SaleControlStateLike;
  salesCapacity: number;
  heldQuantity: number;
  committedQuantity: number;
  purchaseLimit: number;
  checkinOpensAt: string | null;
  checkinClosesAt: string | null;
  /** Milliseconds, UTC: what `expected_updated_at` is compared with after truncation (UCR-110-028). */
  updatedAt: string;
  /** Microseconds, UTC (`created_at`): the sort key the list cursor carries. */
  sortKey: string;
}

const at = (n: number): string => `2026-12-01T00:00:0${n}.000Z`;
/** An Offering row. `n` fixes the reference, the name and the created instant (row 3 is newer than row 2). */
export const offeringRow = (
  n: number,
  overrides: Partial<EntryOfferingRowLike> = {},
): EntryOfferingRowLike => ({
  offeringRef: ref(0x6a0 + n),
  name: `合成 入場券 ${n}`,
  description: "合成の説明",
  unitAmount: "3000",
  currency: "JPY",
  salesStartsAt: "2026-12-10T00:00:00.000Z",
  salesEndsAt: "2026-12-20T00:00:00.000Z",
  saleControlState: "ENABLED",
  salesCapacity: 100,
  heldQuantity: 3,
  committedQuantity: 2,
  purchaseLimit: 4,
  checkinOpensAt: "2026-12-20T00:00:00.000Z",
  checkinClosesAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-05T01:02:03.456Z",
  sortKey: sortKeyOf(at(n)),
  ...overrides,
});

/** The wire detail (SPEC-110 §48.1 API-ADM-ENT-SALES-002, fourteen keys, always present). */
export const detailData = (row: EntryOfferingRowLike) => ({
  offering_ref: row.offeringRef,
  name: row.name,
  description: row.description,
  unit_price: { amount: row.unitAmount, currency: row.currency },
  sales_starts_at: row.salesStartsAt,
  sales_ends_at: row.salesEndsAt,
  sale_control_state: row.saleControlState,
  sales_capacity: row.salesCapacity,
  held_quantity: row.heldQuantity,
  committed_quantity: row.committedQuantity,
  purchase_limit: row.purchaseLimit,
  checkin_opens_at: row.checkinOpensAt,
  checkin_closes_at: row.checkinClosesAt,
  updated_at: row.updatedAt,
});
export const DETAIL_KEYS = [
  "checkin_closes_at",
  "checkin_opens_at",
  "committed_quantity",
  "description",
  "held_quantity",
  "name",
  "offering_ref",
  "purchase_limit",
  "sale_control_state",
  "sales_capacity",
  "sales_ends_at",
  "sales_starts_at",
  "unit_price",
  "updated_at",
];
/** The wire list item (SPEC-110 §48.1 API-ADM-ENT-SALES-001, UCR-110-028: ten keys). */
export const listItemData = (row: EntryOfferingRowLike) => ({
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
});
export const LIST_ITEM_KEYS = [
  "committed_quantity",
  "held_quantity",
  "name",
  "offering_ref",
  "purchase_limit",
  "sale_control_state",
  "sales_capacity",
  "sales_ends_at",
  "sales_starts_at",
  "unit_price",
];

// ---- the list cursor of the Operation ---------------------------------------------------------------------------------

/** API-ADM-ENT-SALES-001 (plan D-10): the Operation ID and one microsecond UTC `created_at`; the Public Reference is the Offering's. */
export const salesListCursor = defineListCursor({
  operationId: "API-ADM-ENT-SALES-001",
  keys: z.tuple([z.string().regex(MICRO_UTC)]),
});
export type SalesListQueryLike = Partial<Record<"sale_control_state", string>>;
/** The values a cursor is bound to: the normalized filter only, no `limit` or `cursor` (§48.3, API-QRY-005). */
export const salesListBinding = (query: SalesListQueryLike = {}) =>
  listCursorBinding({ limit: 30, ...query });
export const issueSalesCursor = (
  position: { sortKey: string; offeringRef: string },
  query: SalesListQueryLike = {},
  key: CursorKey = LIST_KEY,
): string =>
  salesListCursor.encode(
    key,
    { keys: [position.sortKey], publicRef: position.offeringRef },
    salesListBinding(query),
  );
export const openSalesCursor = (
  token: string,
  query: SalesListQueryLike = {},
  key: CursorKey = LIST_KEY,
): { sortKey: string; offeringRef: string } | undefined => {
  const result = salesListCursor.decode(key, token, salesListBinding(query));
  return result.ok
    ? { sortKey: result.position.keys[0], offeringRef: result.position.publicRef }
    : undefined;
};

// ---- the store contract ------------------------------------------------------------------------------------------------

export interface SalesFilterLike {
  saleControlState?: SaleControlStateLike | undefined;
}
export interface SalesPageLike {
  after: { createdAt: string; offeringRef: string } | undefined;
  limit: number;
}
export type SalesListLike =
  | { kind: "listed"; offerings: EntryOfferingRowLike[]; hasMore: boolean }
  | { kind: "unavailable" };
export type SalesReadLike =
  | { kind: "found"; offering: EntryOfferingRowLike }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export interface SalesTransportClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
/** The fields of the body that are present, as the Zod-validated values (name trimmed). Absent fields are absent keys. */
export interface SalesChangesLike {
  name?: string;
  description?: string | null;
  /** The JSON integer of the body (0..99,999,999). */
  unitAmount?: number;
  currency?: string;
  salesStartsAt?: string;
  salesEndsAt?: string;
  saleControlState?: SaleControlStateLike;
  salesCapacity?: number;
  purchaseLimit?: number;
  checkinOpensAt?: string | null;
  checkinClosesAt?: string | null;
}
export interface SalesAuditContextLike {
  requestId: string;
  operationExecutionId: string;
}
export interface SalesUpdateInputLike {
  claim: SalesTransportClaimLike;
  /** The Public Reference of the Administrator (the Principal's Business Profile). */
  actorProfileRef: string;
  offeringRef: string;
  changes: SalesChangesLike;
  /** `expected_updated_at` as sent (milliseconds, UTC) or undefined. */
  expectedUpdatedAt: string | undefined;
  audit: SalesAuditContextLike;
  /** Whether the row read back can be answered; the store judges it before the commit (plan v1.9 D-10). */
  respondable: (offering: EntryOfferingRowLike) => boolean;
}
/** What a refusal in the transaction knows (taken after the lock, UCR-160-008): the counters and the capacity asked for. */
export interface SalesCountersLike {
  salesCapacityBefore: number;
  /** The capacity the request asked for, or the current one when the body has no `sales_capacity`. */
  salesCapacityAfter: number;
  heldQuantity: number;
  committedQuantity: number;
}
export type SalesRuleLike = "period" | "capacity" | "currency";
export type SalesUpdateResultLike =
  | { status: "updated" | "noop" | "replay"; offering: EntryOfferingRowLike }
  | { status: "rule_violation"; rule: SalesRuleLike; counters: SalesCountersLike }
  | { status: "reused" | "not_found" | "stale" | "commit_unknown" | "unavailable" };
/**
 * The result of plan v1.12. Kept out of `SalesUpdateResultLike`, the type of the double's `update`, so that the double still fits
 * the production port before that port carries it; only `setUpdate` takes it.
 */
export type SalesAuditFailedLike = {
  status: "audit_write_failed";
  failure: "temporary" | "unexpected";
};

export type SalesDenialReason = "STATE_CONFLICT" | "DOMAIN_RULE_VIOLATION" | "CAPABILITY_DENIED";
export interface SalesDenialInputLike {
  operationId: "API-ADM-ENT-SALES-001" | "API-ADM-ENT-SALES-002" | "API-ADM-ENT-SALES-003";
  requestId: string;
  operationExecutionId: string;
  /** A Capability denial: STAFF when the Principal holds the Staff Role, else AUTHENTICATED_USER; otherwise ADMINISTRATOR. */
  actorType: "ADMINISTRATOR" | "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  /** ADMINISTRATOR for a refusal after the guard; null for a Capability denial (no Role was used to authorize). */
  effectiveRole: "ADMINISTRATOR" | null;
  reasonCode: SalesDenialReason;
  /** The Offering's Public Reference for a 409 / 422; null for a Capability denial (§34: the target is not looked up). */
  targetRef: string | null;
  /** The four safe counters for a capacity 422 only; null otherwise. */
  summary: SalesCountersLike | null;
}
export type SalesDenialResultLike =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };
export type SalesStoreCall = "list" | "read" | "update" | "denial";

export type SalesFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "SALES.STORE_THROWS"
  | "SALES.STATEMENT_TIMEOUT"
  /** A CHECK violation thrown by `update` (23514, the capacity CHECK): the repository's throw for a defect (G-2). */
  | "SALES.CHECK_VIOLATION"
  | "SALES.DENIAL_UNAVAILABLE"
  | "SALES.DENIAL_THROWS";

export interface RecordingEntrySalesStore {
  readonly listCalls: { filter: SalesFilterLike; page: SalesPageLike }[];
  readonly readCalls: string[];
  readonly updateCalls: SalesUpdateInputLike[];
  readonly denialCalls: SalesDenialInputLike[];
  /** Every call by name, in order. */
  readonly sequence: SalesStoreCall[];
  /** `update` calls: the only call that may write an Offering. */
  mutations(): number;
  list(filter: SalesFilterLike, page: SalesPageLike): Promise<SalesListLike>;
  read(offeringRef: string): Promise<SalesReadLike>;
  update(input: SalesUpdateInputLike): Promise<SalesUpdateResultLike>;
  recordDenial(input: SalesDenialInputLike): Promise<SalesDenialResultLike>;
  inject(point: SalesFaultPoint | undefined): void;
  /** Replaces the rows the stub holds (copies). */
  setRows(rows: EntryOfferingRowLike[]): void;
  setList(result: SalesListLike | undefined): void;
  setRead(result: SalesReadLike | undefined): void;
  /** Makes `update` answer this result (or what the function makes of the input); `undefined` restores `updated`. */
  setUpdate(
    result:
      | SalesUpdateResultLike
      | SalesAuditFailedLike
      | ((input: SalesUpdateInputLike) => SalesUpdateResultLike)
      | undefined,
  ): void;
  setDenial(result: SalesDenialResultLike | undefined): void;
}

function copyUpdate(input: SalesUpdateInputLike): SalesUpdateInputLike {
  // structuredClone throws DataCloneError on a function: clone the data and keep the reference of the predicate.
  const { respondable, ...data } = input;
  const copy: SalesUpdateInputLike = { ...structuredClone(data), respondable };
  copy.claim.keyDigest = Buffer.from(input.claim.keyDigest);
  copy.claim.requestDigest = Buffer.from(input.claim.requestDigest);
  return copy;
}

/** The row the default `update` answers: the stored row (or row 1) with every present field applied. */
const applyChanges = (row: EntryOfferingRowLike, c: SalesChangesLike): EntryOfferingRowLike => ({
  ...row,
  ...(c.name === undefined ? {} : { name: c.name }),
  ...(c.description === undefined ? {} : { description: c.description }),
  ...(c.unitAmount === undefined ? {} : { unitAmount: String(c.unitAmount) }),
  ...(c.currency === undefined ? {} : { currency: c.currency }),
  ...(c.salesStartsAt === undefined ? {} : { salesStartsAt: c.salesStartsAt }),
  ...(c.salesEndsAt === undefined ? {} : { salesEndsAt: c.salesEndsAt }),
  ...(c.saleControlState === undefined ? {} : { saleControlState: c.saleControlState }),
  ...(c.salesCapacity === undefined ? {} : { salesCapacity: c.salesCapacity }),
  ...(c.purchaseLimit === undefined ? {} : { purchaseLimit: c.purchaseLimit }),
  ...(c.checkinOpensAt === undefined ? {} : { checkinOpensAt: c.checkinOpensAt }),
  ...(c.checkinClosesAt === undefined ? {} : { checkinClosesAt: c.checkinClosesAt }),
});

export function createRecordingEntrySalesStore(
  initial: EntryOfferingRowLike[] = [],
): RecordingEntrySalesStore {
  let rows: EntryOfferingRowLike[] = [];
  let fault: SalesFaultPoint | undefined;
  let listResult: SalesListLike | undefined;
  let readResult: SalesReadLike | undefined;
  let updateResult: Parameters<RecordingEntrySalesStore["setUpdate"]>[0];
  let denialResult: SalesDenialResultLike | undefined;
  const listCalls: RecordingEntrySalesStore["listCalls"] = [];
  const readCalls: string[] = [];
  const updateCalls: SalesUpdateInputLike[] = [];
  const denialCalls: SalesDenialInputLike[] = [];
  const sequence: SalesStoreCall[] = [];
  const throwsIfInjected = () => {
    if (fault === "SALES.STORE_THROWS") throw new Error("synthetic entry sales store failure");
    if (fault === "SALES.STATEMENT_TIMEOUT")
      throw Object.assign(new Error("synthetic entry sales store failure"), { code: "57014" });
  };
  const setRows = (next: EntryOfferingRowLike[]) => {
    rows = next.map((row) => structuredClone(row));
  };
  setRows(initial);
  return {
    listCalls,
    readCalls,
    updateCalls,
    denialCalls,
    sequence,
    mutations: () => updateCalls.length,
    setRows,
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    setRead: (result) => {
      readResult = result === undefined ? undefined : structuredClone(result);
    },
    setUpdate: (result) => {
      updateResult = typeof result === "object" ? structuredClone(result) : result;
    },
    setDenial: (result) => {
      denialResult = result === undefined ? undefined : structuredClone(result);
    },
    inject: (point) => {
      fault = point;
    },
    async list(filter, page) {
      sequence.push("list");
      listCalls.push(structuredClone({ filter, page }));
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (listResult !== undefined) return structuredClone(listResult);
      const matched = rows
        .filter(
          (row) =>
            (filter.saleControlState === undefined ||
              row.saleControlState === filter.saleControlState) &&
            (page.after === undefined ||
              row.sortKey < page.after.createdAt ||
              (row.sortKey === page.after.createdAt && row.offeringRef < page.after.offeringRef)),
        )
        .sort((a, b) =>
          a.sortKey === b.sortKey
            ? a.offeringRef < b.offeringRef
              ? 1
              : -1
            : a.sortKey < b.sortKey
              ? 1
              : -1,
        );
      return {
        kind: "listed",
        offerings: structuredClone(matched.slice(0, page.limit)),
        hasMore: matched.length > page.limit,
      };
    },
    async read(offeringRef) {
      sequence.push("read");
      readCalls.push(offeringRef);
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (readResult !== undefined) return structuredClone(readResult);
      const found = rows.find((row) => row.offeringRef === offeringRef);
      return found === undefined
        ? { kind: "not_found" }
        : { kind: "found", offering: structuredClone(found) };
    },
    async update(input) {
      sequence.push("update");
      updateCalls.push(copyUpdate(input));
      throwsIfInjected();
      if (fault === "SALES.CHECK_VIOLATION")
        throw Object.assign(new Error("synthetic check violation"), {
          code: "23514",
          constraint: "ck_entry_ticket_offerings_capacity",
        });
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      const planned = typeof updateResult === "function" ? updateResult(input) : updateResult;
      if (planned !== undefined) return structuredClone(planned) as SalesUpdateResultLike;
      const base =
        rows.find((row) => row.offeringRef === input.offeringRef) ??
        offeringRow(1, { offeringRef: input.offeringRef });
      return { status: "updated", offering: applyChanges(base, input.changes) };
    },
    async recordDenial(input) {
      sequence.push("denial");
      denialCalls.push(structuredClone(input));
      if (fault === "SALES.DENIAL_THROWS") throw new Error("synthetic denial audit failure");
      if (fault === "SALES.DENIAL_UNAVAILABLE") return { status: "failed", failure: "temporary" };
      return structuredClone(denialResult ?? { status: "written" });
    },
  };
}

// ---- the rig ----------------------------------------------------------------------------------------------------------

export interface EntrySalesRigOptions {
  /** Pass no `entryOfferingsAdmin` dependency to createApp (fail closed: 503). */
  readonly omitStore?: boolean;
  readonly store?: RecordingEntrySalesStore;
  readonly principal?: () => ReturnType<typeof rolePrincipal>;
  readonly omitCursorKey?: boolean;
  readonly cursorKey?: CursorKey;
  readonly overrides?: Record<string, unknown>;
  readonly drain?: boolean;
  /** The metrics port of a failed Audit Event write (`r39x_audit_write_failures_total`); absent => not counted. */
  readonly auditWriteFailures?: RecordingAuditWriteFailureMetrics;
}
export interface EntrySalesRig extends OwnerOrderRig {
  readonly sales: RecordingEntrySalesStore;
  /** GET /api/v1/admin/entry-offerings{query} with the Bearer token unless `headers` replaces it. */
  listOfferings(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/admin/entry-offerings/{ref}{query}. */
  readOffering(
    offeringRef: string,
    query?: string,
    headers?: Record<string, string>,
  ): Promise<Response>;
  /** PATCH /api/v1/admin/entry-offerings/{ref} with the Bearer token, the Origin and `Idempotency-Key: key` (`null` leaves it out). */
  updateOffering(
    offeringRef: string,
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** The same with a raw string body. */
  updateRaw(
    offeringRef: string,
    body: string,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** Stage 3 counters written for the admin_mutation resource rule (SEC-ABU-029: none for a request refused before Stage 3). */
  stage3Keys(): string[];
}

export function entrySalesRig(options: EntrySalesRigOptions = {}): EntrySalesRig {
  const sales = options.store ?? createRecordingEntrySalesStore([offeringRow(1)]);
  const base = ownerOrderRig({
    principal: options.principal ?? (() => rolePrincipal("admin")),
    ...(options.omitCursorKey === undefined ? {} : { omitCursorKey: options.omitCursorKey }),
    ...(options.cursorKey === undefined ? {} : { cursorKey: options.cursorKey }),
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
    dependencies: {
      ...(options.omitStore ? {} : { entryOfferingsAdmin: sales }),
      ...(options.auditWriteFailures === undefined
        ? {}
        : { auditWriteFailures: options.auditWriteFailures }),
    },
  });
  return {
    ...base,
    sales,
    listOfferings: (query = "", headers = bearer) => base.send(salesPath(query), { headers }),
    readOffering: (offeringRef, query = "", headers = bearer) =>
      base.send(offeringPath(offeringRef, query), { headers }),
    updateOffering: (offeringRef, body, key = KEY, headers = {}) =>
      base.send(offeringPath(offeringRef), {
        method: "PATCH",
        headers: mutationHeaders(key, headers),
        body: JSON.stringify(body),
      }),
    updateRaw: (offeringRef, body, key = KEY, headers = {}) =>
      base.send(offeringPath(offeringRef), {
        method: "PATCH",
        headers: mutationHeaders(key, headers),
        body,
      }),
    stage3Keys: () =>
      base.trs.store
        .keys()
        .filter(
          (name) => name.includes("admin_mutation.resource") && base.trs.store.count(name) > 0,
        ),
  };
}

/** The Stage 3 rule of the Operation lowered to `limit` per 60 seconds (a config override is below the canonical ceiling). */
export const resourceLimit = (limit: number): Record<string, unknown> => ({
  admin_mutation: {
    burst_limit: 10,
    sustained_limit: 30,
    additional: { "admin_mutation.resource": { limit, window_seconds: 60 } },
  },
});

// ---- expectations the route must meet --------------------------------------------------------------------------------

/**
 * The claim the route must hand the store (API-IDM-005): the lower-case path parameter, no query, and the body AFTER Zod
 * (`name` trimmed, every present field, `expected_updated_at` included when sent).
 */
export const expectedUpdateClaim = (
  offeringRef: string,
  validatedBody: Record<string, unknown>,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): SalesTransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: "API-ADM-ENT-SALES-003",
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: { offering_ref: offeringRef.toLowerCase() },
    query: {},
    body: validatedBody,
  }),
});

const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The denial audit a refusal after the guard writes (UCR-160-008): the Administrator who was authorized, the Offering as the target. */
export const denialOf = (
  reasonCode: "STATE_CONFLICT" | "DOMAIN_RULE_VIOLATION",
  summary: SalesCountersLike | null = null,
  offeringRef: string = OFFERING_REF,
) => ({
  operationId: "API-ADM-ENT-SALES-003" as const,
  requestId: expect.stringMatching(UUID_ANY),
  operationExecutionId: expect.stringMatching(UUID_ANY),
  actorType: "ADMINISTRATOR" as const,
  actorProfileRef: PROFILE_REF,
  effectiveRole: "ADMINISTRATOR" as const,
  reasonCode,
  targetRef: offeringRef,
  summary,
});

export const COUNTERS: SalesCountersLike = {
  salesCapacityBefore: 100,
  salesCapacityAfter: 4,
  heldQuantity: 3,
  committedQuantity: 2,
};

// ---- createApp on a real repository (the DB tests) ---------------------------------------------------------------------

export interface SalesDbAppOptions {
  /** The repository under test (`createEntryOfferingAdminRepository(pool)`, or the same on a wrapped pool). */
  readonly store: unknown;
  /** The Business Profile the stub Principal source reports. */
  readonly actor: { ref: string; authSubject: string };
  /** The Roles the stub Principal source reports on each request (default: ADMINISTRATOR). */
  readonly roles?: () => readonly string[];
  readonly overrides?: Record<string, unknown>;
  readonly cursorKey?: CursorKey;
  /** The metrics port of a failed Audit Event write; absent => not counted. */
  readonly auditWriteFailures?: RecordingAuditWriteFailureMetrics;
}
export interface SalesDbApp {
  readonly records: Record<string, unknown>[];
  readonly trs: ReturnType<typeof createTestRateLimit>;
  list(query?: string): Promise<Response>;
  read(offeringRef: string, query?: string): Promise<Response>;
  update(
    offeringRef: string,
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  updateRaw(
    offeringRef: string,
    body: string,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
}

/**
 * createApp on a real Offering admin repository, the in-memory rate limit (one per app, so that a race has no shared limiter)
 * and a recording logger. The verifier names the actor's Auth Subject; the Principal source is the stub (a verified Business
 * Profile with the Roles of `roles()`).
 */
export function salesDbApp(options: SalesDbAppOptions): SalesDbApp {
  const records: Record<string, unknown>[] = [];
  const trs = createTestRateLimit({ overrides: options.overrides ?? {} });
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const verifier: TokenVerifier = { verify: async () => ({ subject: options.actor.authSubject }) };
  const stub: PrincipalStore = {
    findByAuthSubject: async () => ({
      directory: { authSubject: options.actor.authSubject, emailVerified: true },
      profile: { id: "1", publicRef: options.actor.ref, authSubject: options.actor.authSubject },
      roles: [...(options.roles?.() ?? ["ADMINISTRATOR"])],
    }),
  };
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    rateLimit: trs.rateLimit,
    auth: { verifier, store: stub },
    // Spread, so that this file compiles before AppDependencies carries the port (PR-L2-6 C4).
    ...{ entryOfferingsAdmin: options.store, listCursorKey: options.cursorKey ?? LIST_KEY },
    ...(options.auditWriteFailures === undefined
      ? {}
      : { auditWriteFailures: options.auditWriteFailures }),
  } as unknown as Parameters<typeof createApp>[0]);
  const send = async (path: string, init: RequestInit): Promise<Response> =>
    app.request(`${API}${path}`, init, peer());
  return {
    records,
    trs,
    list: (query = "") => send(salesPath(query), { headers: bearer }),
    read: (offeringRef, query = "") => send(offeringPath(offeringRef, query), { headers: bearer }),
    update: (offeringRef, body, key = KEY, headers = {}) =>
      send(offeringPath(offeringRef), {
        method: "PATCH",
        headers: mutationHeaders(key, headers),
        body: JSON.stringify(body),
      }),
    updateRaw: (offeringRef, body, key = KEY, headers = {}) =>
      send(offeringPath(offeringRef), {
        method: "PATCH",
        headers: mutationHeaders(key, headers),
        body,
      }),
  };
}

/** What a repository-level case hands `update`: the claim, the Actor, the Offering, the changes and the audit context. */
export const updateInput = (
  actorProfileRef: string,
  offeringRef: string,
  changes: SalesChangesLike,
  validatedBody: Record<string, unknown>,
  options: {
    key?: string;
    expectedUpdatedAt?: string;
    respondable?: SalesUpdateInputLike["respondable"];
  } = {},
): SalesUpdateInputLike => ({
  claim: expectedUpdateClaim(offeringRef, validatedBody, options.key ?? KEY, actorProfileRef),
  actorProfileRef,
  offeringRef,
  changes,
  expectedUpdatedAt: options.expectedUpdatedAt,
  audit: {
    requestId: "00000000-0000-4000-8000-0000000000e1",
    operationExecutionId: "00000000-0000-4000-8000-0000000000e2",
  },
  respondable: options.respondable ?? (() => true),
});
/** A denial a repository-level case hands `recordDenial`. */
export const denialInput = (
  actorProfileRef: string,
  offeringRef: string | null,
  reasonCode: SalesDenialReason,
  summary: SalesCountersLike | null = null,
): SalesDenialInputLike => ({
  operationId: "API-ADM-ENT-SALES-003",
  requestId: "00000000-0000-4000-8000-0000000000e3",
  operationExecutionId: "00000000-0000-4000-8000-0000000000e4",
  actorType: "ADMINISTRATOR",
  actorProfileRef,
  effectiveRole: reasonCode === "CAPABILITY_DENIED" ? null : "ADMINISTRATOR",
  reasonCode,
  targetRef: offeringRef,
  summary,
});
