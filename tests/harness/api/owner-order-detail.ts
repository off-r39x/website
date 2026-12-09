// Test double and rig for API-ORD-003 (PR-L1-2e-1a, SPEC-110 §31, UCR-110-019). Test only: a recording
// OwnerOrderReadStore, its DI fault injection (SPEC-170 TST-FLT: FP.DB.*; ORDER.* are this harness's own injection
// points, not SPEC-170 Fault Points) and a createApp rig built like eligibilityRig. Synthetic data only; nothing here
// is reachable from production code.
//
// PR-L1-2e-1b (API-ORD-001, SPEC-110 §31 / §12) adds the list half of the same store (`listOwnerOrders`), the rows and the
// wire shape of a list item, the signed list cursor of the Operation (so that a test can issue, decode and forge one) and
// `list()` / `listCursorKey` on the rig. The list contract is declared by PR-L1-2e-1b C1 from the plan's repository section
// (C3, step 1: OwnerOrderListInput / OwnerOrderListRow / OwnerOrderList); C3 / C4 follow these field names (the DB tests go
// through HTTP and do not depend on them).
//
// The store contract below is declared by PR-L1-2e-1a C1 from the plan's repository section (C3, step 1): the plan
// names the columns, this file names the fields (camelCase, as the other repositories do). The port is declared
// here, not imported, because the production type does not exist before C3 / C4. The result shape
// ({ kind: "found" | "not_found" | "unavailable" }, `notifications`) is the plan's; the field names of the order row are
// this harness's declaration and C3 / C4 follow them (the DB tests go through HTTP and do not depend on them).
import { z } from "zod";
import { createApp } from "../../../apps/api/src/api/app.ts";
import {
  type CursorBinding,
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { syntheticCursorKey } from "../pagination.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import { createRecordingPublicContentStore } from "./public-read.ts";
import {
  API,
  bearer,
  GOOD,
  PROFILE_REF,
  type PrincipalKind,
  principalRow,
  SUBJECT,
  WEB,
} from "./self-profile.ts";

export type { PrincipalKind };
export { API, bearer, GOOD, PROFILE_REF, principalRow, SUBJECT, WEB };

export const ref = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const orderPath = (orderRef: string, query = ""): string =>
  `/api/v1/self/orders/${orderRef}${query}`;
/** API-ORD-001 (PR-L1-2e-1b). */
export const LIST_PATH = "/api/v1/self/orders";
export const listPath = (query = ""): string => `${LIST_PATH}${query}`;
export const ORDER_REF = ref(0x501);
/** A reference with hex letters, so that `toUpperCase()` changes it (ORDER_REF has none). */
export const LETTERED_ORDER_REF = ref(0x5ab);
export const MISSING_ORDER_REF = ref(0x5ff);
export const OTHER_PROFILE_MARKER = ref(0x99);
export const ENTRY_TARGET_REF = ref(0x511);
export const GOODS_TARGET_REF = ref(0x512);
export const TICKET_REF_1 = ref(0x521);
export const TICKET_REF_2 = ref(0x522);
export const GOODS_ITEM_REF = ref(0x531);
export const KARAOKE_TARGET_REF = ref(0x513);
export const RESERVATION_REF = ref(0x541);
/** The Karaoke Slot's usage window (SPEC-100 §28, milliseconds, UTC, `wireTime`). */
export const SLOT_START = "2026-12-20T03:00:00.000Z";
export const SLOT_END = "2026-12-20T03:30:00.000Z";
export const RECEIPT_HOST = "receipt.example.test";
export const RECEIPT_URL = `https://${RECEIPT_HOST}/r/synthetic-order-501`;
export const CREATED_AT = "2026-12-01T01:02:03.456Z";

export type OrderStateLike =
  | "PREPARED"
  | "AWAITING_PAYMENT"
  | "CONFIRMED"
  | "PAYMENT_FAILED"
  | "CANCELED"
  | "EXPIRED"
  | "REVIEW_REQUIRED";
export type PurposeLike =
  | "ENTRY_TICKET_PURCHASE"
  | "GOODS_PURCHASE"
  | "ENTRY_GOODS_PURCHASE"
  | "KARAOKE_PURCHASE";

export interface OwnerOrderLineLike {
  lineNo: number;
  kind: "ENTRY" | "GOODS" | "KARAOKE";
  targetRef: string;
  name: string;
  quantity: number;
  /** A decimal string of the minor unit (`unit_amount::text`). */
  unitAmount: string;
  /** `line_total_amount::text`. */
  lineTotalAmount: string;
  /** The Karaoke Slot's usage window (SPEC-100 §28) for a KARAOKE line, null for the others (plan v6.3, K-1). */
  slot: { usageStart: string; usageEnd: string } | null;
}
export interface OwnerOrderRowLike {
  orderRef: string;
  purpose: PurposeLike;
  state: OrderStateLike;
  /** Milliseconds, UTC, `...Z` (`wireTime`). */
  createdAt: string;
  totalAmount: string;
  currency: string;
  lines: OwnerOrderLineLike[];
  /** Read whatever the state is; only CONFIRMED may show them (the service and the schema decide). */
  entryTicketRefs: string[];
  goodsItemRefs: string[];
  /** The earliest completed Payment Binding's URL (Q14(b)-A), or null. Not yet judged for its form (Q14(c)-A). */
  receiptUrl: string | null;
  /**
   * The Public Reference of the Order's Karaoke Reservation whatever its State, or null when there is none (plan v6.3,
   * K-2, Q15(a)-A). Only a CONFIRMED KARAOKE_PURCHASE may show it (the service and the schema decide).
   */
  reservationRef: string | null;
}
export type NotificationReadLike =
  | {
      kind: "read";
      rows: { type: string; state: string }[];
      /** The Order's Karaoke Reservation is CANCELED, read in the same statement as the rows (plan v6.3, K-3). */
      reservationCanceled: boolean;
    }
  | { kind: "failed" };
export type OwnerOrderReadLike =
  | { kind: "found"; order: OwnerOrderRowLike; notifications: NotificationReadLike }
  | { kind: "not_found" }
  | { kind: "unavailable" };
export interface OwnerOrderReadInputLike {
  profileRef: string;
  orderRef: string;
}

/** An ENTRY_GOODS_PURCHASE Order of two lines (Entry quantity 2, Goods quantity 1), CONFIRMED, with its entitlements. */
export const confirmedRow = (overrides: Partial<OwnerOrderRowLike> = {}): OwnerOrderRowLike => ({
  orderRef: ORDER_REF,
  purpose: "ENTRY_GOODS_PURCHASE",
  state: "CONFIRMED",
  createdAt: CREATED_AT,
  totalAmount: "7500",
  currency: "JPY",
  lines: [
    {
      lineNo: 1,
      kind: "ENTRY",
      targetRef: ENTRY_TARGET_REF,
      name: "synthetic-entry-ticket",
      quantity: 2,
      unitAmount: "3000",
      lineTotalAmount: "6000",
      slot: null,
    },
    {
      lineNo: 2,
      kind: "GOODS",
      targetRef: GOODS_TARGET_REF,
      name: "synthetic-goods",
      quantity: 1,
      unitAmount: "1500",
      lineTotalAmount: "1500",
      slot: null,
    },
  ],
  entryTicketRefs: [TICKET_REF_1, TICKET_REF_2],
  goodsItemRefs: [GOODS_ITEM_REF],
  receiptUrl: RECEIPT_URL,
  reservationRef: null,
  ...overrides,
});

/** A KARAOKE_PURCHASE Order of one KARAOKE line (quantity 1), CONFIRMED, with its Reservation (plan v6.3, C-1a-K). */
export const karaokeRow = (overrides: Partial<OwnerOrderRowLike> = {}): OwnerOrderRowLike => ({
  orderRef: ORDER_REF,
  purpose: "KARAOKE_PURCHASE",
  state: "CONFIRMED",
  createdAt: CREATED_AT,
  totalAmount: "3000",
  currency: "JPY",
  lines: [
    {
      lineNo: 1,
      kind: "KARAOKE",
      targetRef: KARAOKE_TARGET_REF,
      name: "synthetic-karaoke-slot",
      quantity: 1,
      unitAmount: "3000",
      lineTotalAmount: "3000",
      slot: { usageStart: SLOT_START, usageEnd: SLOT_END },
    },
  ],
  entryTicketRefs: [],
  goodsItemRefs: [],
  receiptUrl: RECEIPT_URL,
  reservationRef: RESERVATION_REF,
  ...overrides,
});

/** The wire body for `karaokeRow()` with a SENT notification. */
export const karaokeData = () => ({
  order_ref: ORDER_REF,
  purpose: "KARAOKE_PURCHASE",
  state: "CONFIRMED",
  outcome: "CONFIRMED",
  created_at: CREATED_AT,
  total: { amount: "3000", currency: "JPY" },
  items: [
    {
      line_no: 1,
      kind: "KARAOKE",
      target_ref: KARAOKE_TARGET_REF,
      name: "synthetic-karaoke-slot",
      quantity: 1,
      unit_price: { amount: "3000", currency: "JPY" },
      subtotal: { amount: "3000", currency: "JPY" },
      slot: { usage_start: SLOT_START, usage_end: SLOT_END },
    },
  ],
  notification_summary: { status: "SENT" },
  receipt: { url: RECEIPT_URL },
  entitlements: {
    entry_ticket_refs: [],
    reservation_ref: RESERVATION_REF,
    goods_item_refs: [],
  },
});

/** A successful notification read of the given rows (the Order's Reservation is not CANCELED unless said). */
export const notificationRead = (
  rows: { type: string; state: string }[],
  reservationCanceled = false,
): NotificationReadLike => ({ kind: "read", rows, reservationCanceled });

/** The wire body the plan's §31 gives for `confirmedRow()` with a SENT notification. */
export const confirmedData = () => ({
  order_ref: ORDER_REF,
  purpose: "ENTRY_GOODS_PURCHASE",
  state: "CONFIRMED",
  outcome: "CONFIRMED",
  created_at: CREATED_AT,
  total: { amount: "7500", currency: "JPY" },
  items: [
    {
      line_no: 1,
      kind: "ENTRY",
      target_ref: ENTRY_TARGET_REF,
      name: "synthetic-entry-ticket",
      quantity: 2,
      unit_price: { amount: "3000", currency: "JPY" },
      subtotal: { amount: "6000", currency: "JPY" },
      slot: null,
    },
    {
      line_no: 2,
      kind: "GOODS",
      target_ref: GOODS_TARGET_REF,
      name: "synthetic-goods",
      quantity: 1,
      unit_price: { amount: "1500", currency: "JPY" },
      subtotal: { amount: "1500", currency: "JPY" },
      slot: null,
    },
  ],
  notification_summary: { status: "SENT" },
  receipt: { url: RECEIPT_URL },
  entitlements: {
    entry_ticket_refs: [TICKET_REF_1, TICKET_REF_2],
    reservation_ref: null,
    goods_item_refs: [GOODS_ITEM_REF],
  },
});

/** The CONFIRMED Order of `confirmedRow()` owned by `ownerProfileRef`, with one SENT notification. */
export const storedConfirmed = (ownerProfileRef: string = PROFILE_REF): StoredOrder => ({
  ownerProfileRef,
  order: confirmedRow(),
  notifications: notificationRead([{ type: "ENTRY_GOODS_PURCHASE_CONFIRMED", state: "SENT" }]),
});

/** The CONFIRMED Karaoke Order of `karaokeRow()` owned by `ownerProfileRef`, with one SENT notification. */
export const storedKaraoke = (ownerProfileRef: string = PROFILE_REF): StoredOrder => ({
  ownerProfileRef,
  order: karaokeRow(),
  notifications: notificationRead([{ type: "KARAOKE_RESERVATION_CONFIRMED", state: "SENT" }]),
});

// ---- API-ORD-001 (PR-L1-2e-1b) -------------------------------------------------------------------------------------------

export interface OwnerOrderListLineLike {
  kind: "ENTRY" | "GOODS" | "KARAOKE";
  name: string;
  quantity: number;
}
export interface OwnerOrderListRowLike {
  orderRef: string;
  purpose: PurposeLike;
  state: OrderStateLike;
  /** Milliseconds, UTC, `...Z` (`wireTime`): what the item shows. */
  createdAt: string;
  /** Microseconds, UTC, `...ffffffZ` (plan D-2): the sort key the cursor carries. */
  sortKey: string;
  totalAmount: string;
  currency: string;
  lines: OwnerOrderListLineLike[];
}
export interface OwnerOrderListInputLike {
  profileRef: string;
  after: { createdAt: string; orderRef: string } | undefined;
  limit: number;
}
export type OwnerOrderListLike =
  | { kind: "listed"; orders: OwnerOrderListRowLike[]; hasMore: boolean }
  | { kind: "unavailable" };
/** An Order of the list store: the Public Reference of the Profile that owns it, and the row. */
export interface StoredListRow {
  ownerProfileRef: string;
  row: OwnerOrderListRowLike;
}

/** The microsecond sort key of a millisecond instant (`...456Z` -> `...456000Z`). */
export const sortKeyOf = (createdAt: string): string => createdAt.replace(/Z$/, "000Z");
/** A CONFIRMED ENTRY_GOODS_PURCHASE row of two lines, as the list shows it. */
export const listRow = (overrides: Partial<OwnerOrderListRowLike> = {}): OwnerOrderListRowLike => ({
  orderRef: ORDER_REF,
  purpose: "ENTRY_GOODS_PURCHASE",
  state: "CONFIRMED",
  createdAt: CREATED_AT,
  sortKey: sortKeyOf(overrides.createdAt ?? CREATED_AT),
  totalAmount: "7500",
  currency: "JPY",
  lines: [
    { kind: "ENTRY", name: "synthetic-entry-ticket", quantity: 2 },
    { kind: "GOODS", name: "synthetic-goods", quantity: 1 },
  ],
  ...overrides,
});
const OUTCOME_OF_STATE: Record<OrderStateLike, string> = {
  PREPARED: "PENDING",
  AWAITING_PAYMENT: "PENDING",
  CONFIRMED: "CONFIRMED",
  PAYMENT_FAILED: "TERMINAL_FAILURE",
  CANCELED: "TERMINAL_FAILURE",
  EXPIRED: "TERMINAL_FAILURE",
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
};
/** The wire item (SPEC-110 §31, seven keys) of a list row. */
export const listItemData = (row: OwnerOrderListRowLike) => ({
  order_ref: row.orderRef,
  purpose: row.purpose,
  state: row.state,
  outcome: OUTCOME_OF_STATE[row.state],
  created_at: row.createdAt,
  total: { amount: row.totalAmount, currency: row.currency },
  items: row.lines.map(({ kind, name, quantity }) => ({ kind, name, quantity })),
});
const fromDetail = (stored: StoredOrder): StoredListRow => ({
  ownerProfileRef: stored.ownerProfileRef,
  row: {
    orderRef: stored.order.orderRef,
    purpose: stored.order.purpose,
    state: stored.order.state,
    createdAt: stored.order.createdAt,
    sortKey: sortKeyOf(stored.order.createdAt),
    totalAmount: stored.order.totalAmount,
    currency: stored.order.currency,
    lines: stored.order.lines.map(({ kind, name, quantity }) => ({ kind, name, quantity })),
  },
});

/** Plan D-2: the cursor's one sort key is the microsecond UTC instant of `created_at`. */
export const MICRO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** The cursor definition of API-ORD-001 (plan C-1a-L step 9 of 1b): the Operation ID and the key shape are authenticated. */
export const orderListCursor = defineListCursor({
  operationId: "API-ORD-001",
  keys: z.tuple([z.string().regex(MICRO_UTC)]),
});
export const LIST_KEY = syntheticCursorKey(13, 1);
/** The binding the Operation signs with: the query without `limit` / `cursor`, plus the caller's Business Profile (plan D-3). */
export const listBinding = (profileRef: string = PROFILE_REF): CursorBinding =>
  listCursorBinding({ limit: 30 }, { profile_ref: profileRef });
/** A cursor the Operation would issue for `profileRef` after the row at (`sortKey`, `orderRef`). */
export const issueListCursor = (
  position: { sortKey: string; orderRef: string },
  profileRef: string = PROFILE_REF,
  key: CursorKey = LIST_KEY,
): string =>
  orderListCursor.encode(
    key,
    { keys: [position.sortKey], publicRef: position.orderRef },
    listBinding(profileRef),
  );
/** What a cursor of the Operation carries once opened with the right key, Operation and binding (or `undefined`). */
export const openListCursor = (
  token: string,
  profileRef: string = PROFILE_REF,
  key: CursorKey = LIST_KEY,
): { sortKey: string; orderRef: string } | undefined => {
  const result = orderListCursor.decode(key, token, listBinding(profileRef));
  return result.ok
    ? { sortKey: result.position.keys[0], orderRef: result.position.publicRef }
    : undefined;
};

export type OwnerOrderFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "ORDER.STORE_THROWS"
  | "ORDER.STATEMENT_TIMEOUT";

export interface StoredOrder {
  /** The Public Reference of the Profile that owns the Order. */
  ownerProfileRef: string;
  order: OwnerOrderRowLike;
  notifications: NotificationReadLike;
}
export interface RecordingOwnerOrderStore {
  readonly calls: OwnerOrderReadInputLike[];
  /** Every call of `listOwnerOrders` (API-ORD-001), in order. The detail's `calls` is not touched by the list. */
  readonly listCalls: OwnerOrderListInputLike[];
  readOwnerOrder(input: OwnerOrderReadInputLike): Promise<OwnerOrderReadLike>;
  /**
   * API-ORD-001: by default the rows of the owner, in plan D-4 order (`sortKey` desc, then `orderRef` desc), after
   * `input.after` (strictly smaller), `limit + 1` read and `limit` returned with `hasMore`; another Profile's row is
   * never returned. `setList` / `setListRows` change what it answers.
   */
  listOwnerOrders(input: OwnerOrderListInputLike): Promise<OwnerOrderListLike>;
  inject(point: OwnerOrderFaultPoint | undefined): void;
  /** Replaces the Orders the stub holds (copies). The default list rows follow them (one row per detail Order). */
  set(orders: StoredOrder[]): void;
  /** Replaces the rows the list reads (copies), whatever the detail Orders are. */
  setListRows(rows: StoredListRow[]): void;
  /** Makes `listOwnerOrders` answer this result whatever the input is (`undefined` restores the store behaviour). */
  setList(result: OwnerOrderListLike | undefined): void;
}

/**
 * A stub that behaves like the repository contract: it answers `found` only when both the Order reference and the
 * owner match (another Profile's Order and a missing one are both `not_found`), and never writes.
 */
export function createRecordingOwnerOrderStore(
  initial: StoredOrder[] = [storedConfirmed()],
): RecordingOwnerOrderStore {
  let orders: StoredOrder[] = [];
  let listRows: StoredListRow[] | undefined;
  let listResult: OwnerOrderListLike | undefined;
  const calls: OwnerOrderReadInputLike[] = [];
  const listCalls: OwnerOrderListInputLike[] = [];
  let fault: OwnerOrderFaultPoint | undefined;
  const set = (next: StoredOrder[]) => {
    orders = next.map((stored) => structuredClone(stored));
  };
  set(initial);
  return {
    calls,
    listCalls,
    set,
    setListRows: (rows) => {
      listRows = rows.map((stored) => structuredClone(stored));
    },
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    inject: (point) => {
      fault = point;
    },
    async listOwnerOrders(input): Promise<OwnerOrderListLike> {
      listCalls.push({
        profileRef: input.profileRef,
        after: input.after === undefined ? undefined : { ...input.after },
        limit: input.limit,
      });
      if (fault === "ORDER.STORE_THROWS") throw new Error("synthetic order store failure");
      if (fault === "ORDER.STATEMENT_TIMEOUT")
        throw Object.assign(new Error("synthetic order store failure"), { code: "57014" });
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (listResult !== undefined) return structuredClone(listResult);
      const rows = (listRows ?? orders.map(fromDetail))
        .filter((stored) => stored.ownerProfileRef === input.profileRef)
        .map((stored) => stored.row)
        .filter(
          (row) =>
            input.after === undefined ||
            row.sortKey < input.after.createdAt ||
            (row.sortKey === input.after.createdAt && row.orderRef < input.after.orderRef),
        )
        .sort((a, b) =>
          a.sortKey === b.sortKey
            ? a.orderRef < b.orderRef
              ? 1
              : -1
            : a.sortKey < b.sortKey
              ? 1
              : -1,
        );
      return {
        kind: "listed",
        orders: structuredClone(rows.slice(0, input.limit)),
        hasMore: rows.length > input.limit,
      };
    },
    async readOwnerOrder(input): Promise<OwnerOrderReadLike> {
      calls.push({ profileRef: input.profileRef, orderRef: input.orderRef });
      if (fault === "ORDER.STORE_THROWS") throw new Error("synthetic order store failure");
      // The store throws SQLSTATE 57014; the real repository answers `unavailable` for it, and the HTTP boundary's
      // common classification (errorFromException, 503) stays under test for a store that throws instead.
      if (fault === "ORDER.STATEMENT_TIMEOUT")
        throw Object.assign(new Error("synthetic order store failure"), { code: "57014" });
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      const found = orders.find(
        (stored) =>
          stored.order.orderRef === input.orderRef && stored.ownerProfileRef === input.profileRef,
      );
      return found
        ? {
            kind: "found",
            order: structuredClone(found.order),
            notifications: structuredClone(found.notifications),
          }
        : { kind: "not_found" };
    },
  };
}

export interface OwnerOrderRigOptions {
  /** Pass no `ownerOrders` dependency to createApp (fail-closed case). */
  readonly omitStore?: boolean;
  readonly store?: RecordingOwnerOrderStore;
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  /** createApp's drain switch; the rig's `state.draining` is read per request. */
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
  /**
   * SEC-PAY-017 / INF-PRV-004: the Stripe receipt host allowlist given to createApp. Defaults to the host of
   * RECEIPT_URL, so the stored URL of the fixtures is shown.
   */
  readonly receiptAllowedHosts?: readonly string[];
  /** Pass no `stripeReceiptAllowedHosts` dependency to createApp (plan C-1a-R, R-5). */
  readonly omitReceiptHosts?: boolean;
  /** More createApp dependencies (for example a purchaseEligibility store for the control cases). */
  readonly dependencies?: Record<string, unknown>;
  /** Pass no `listCursorKey` to createApp (API-ORD-001 fails closed: 503, INF-SEC-007). */
  readonly omitCursorKey?: boolean;
  /** The app's list cursor key (default: fill 13, version 1). */
  readonly cursorKey?: CursorKey;
}
export interface OwnerOrderRig {
  readonly app: ReturnType<typeof createApp>;
  readonly store: RecordingOwnerOrderStore;
  readonly trs: TestRateLimit;
  readonly order: string[];
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  readonly state: { draining: boolean };
  principalReads(): number;
  send(path: string, init?: RequestInit): Promise<Response>;
  /** GET /api/v1/self/orders/{orderRef}{query} with the Bearer token unless `headers` replaces it. */
  get(orderRef: string, query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/self/orders{query} (API-ORD-001) with the Bearer token unless `headers` replaces it. */
  list(query?: string, headers?: Record<string, string>): Promise<Response>;
}

export function ownerOrderRig(options: OwnerOrderRigOptions = {}): OwnerOrderRig {
  const order: string[] = [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const state = { draining: false };
  let principalReads = 0;
  const store = options.store ?? createRecordingOwnerOrderStore();
  const trs = createTestRateLimit({ overrides: options.overrides ?? {} });
  const evaluate = trs.store.evaluate.bind(trs.store);
  trs.store.evaluate = async (mode, rules, id) => {
    order.push(`store:${mode}`);
    return evaluate(mode, rules, id);
  };
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      const record = JSON.parse(line) as Record<string, unknown>;
      records.push(record);
      order.push(`log:${String(record.event_name)}`);
    },
  );
  const inner: TokenVerifier = options.verifier ?? {
    verify: async (token) => {
      if (token.endsWith("YmFk")) throw new AuthFailure("unauthenticated");
      return { subject: SUBJECT };
    },
  };
  const principal = options.principal ?? (() => principalRow("verified"));
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    auth: {
      verifier: {
        verify: async (token) => {
          order.push("verify");
          return inner.verify(token);
        },
      },
      store: {
        findByAuthSubject: async () => {
          principalReads += 1;
          order.push("db");
          return principal();
        },
      },
    },
    rateLimit: trs.rateLimit,
    publicContent: createRecordingPublicContentStore(),
    ...(options.omitStore ? {} : { ownerOrders: store }),
    ...(options.omitCursorKey ? {} : { listCursorKey: options.cursorKey ?? LIST_KEY }),
    ...(options.omitReceiptHosts
      ? {}
      : { stripeReceiptAllowedHosts: options.receiptAllowedHosts ?? [RECEIPT_HOST] }),
    ...(options.dependencies ?? {}),
    ...(options.drain ? { draining: () => state.draining } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(path.startsWith("http") ? path : `${API}${path}`, init, peer());
  return {
    app,
    store,
    trs,
    order,
    records,
    lines,
    state,
    principalReads: () => principalReads,
    send,
    get: (orderRef, query = "", headers = bearer) => send(orderPath(orderRef, query), { headers }),
    list: (query = "", headers = bearer) => send(listPath(query), { headers }),
  };
}

export const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;
