// Test double and rig for API-ORD-002 (PR-L1-2e-3, SPEC-110 §30). Test only: a recording stand-in of the
// OrderCancellationStore (the four functions of packages/db/src/transactions/order-cancellation.ts, plan D-2 (3)), the Provider port
// double of order-cancellation-double.ts and one createApp rig that serves both the no-database cases (the recording store and a
// recording owner Order store) and the real-PostgreSQL cases (`orderCancelRig({ store, owner })` over the real repositories on a
// pool; the Principal source is a stub that names a real row). The store contract is declared here, not imported, because the
// production type does not exist before PR-L1-2e-3 C3 / C4: the field names are the plan's D-2 (3) and (5) and C3 / C4 follow
// them (the DB tests go through HTTP and do not depend on them). Synthetic data only; nothing here is reachable from production
// code (production-no-tests).
import { type AppRateLimit, createApp } from "../../../apps/api/src/api/app.ts";
import { keyDigest, requestDigest } from "../../../apps/api/src/api/middleware/idempotency.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { observeDatabase } from "../../../packages/db/src/observability.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { RateLimitStoreError } from "../../../packages/security/src/index.ts";
import type { ReleaseInputLike } from "../db/order-release-fixtures.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import {
  type CheckoutClosureDouble,
  type CheckoutPaymentCloser,
  createCheckoutClosureDouble,
} from "./order-cancellation-double.ts";
import {
  confirmedRow,
  createRecordingOwnerOrderStore,
  notificationRead,
  type RecordingOwnerOrderStore,
  type StoredOrder,
} from "./owner-order-detail.ts";
import { createRecordingPublicContentStore } from "./public-read.ts";
import { API, bearer, PROFILE_REF, principalRow, SUBJECT, WEB } from "./self-profile.ts";

// The logger the rig writes with (what a closer made by `closerWith` logs through).
type RecordingLogger = ReturnType<typeof createLogger>;

export { createCheckoutClosureDouble } from "./order-cancellation-double.ts";
export { API, bearer, confirmedRow, PROFILE_REF, principalRow, SUBJECT, WEB };

export const ref = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const cancelPath = (orderRef: string, query = ""): string =>
  `/api/v1/self/orders/${orderRef}/cancel${query}`;
/** An Idempotency-Key of 16 to 128 printable ASCII characters (API-IDM-011). */
export const KEY = "synthetic-key-0000000001";
export const OTHER_KEY = "synthetic-key-0000000002";
export const ORDER_REF = ref(0x701);
export const OTHER_ORDER_REF = ref(0x702);
export const MISSING_ORDER_REF = ref(0x7ff);
export const ATTEMPT_REF = ref(0x711);
export const SESSION_ID = "cs_test_synthetic0000000000000001";
export const CASE_REF_ENT = ref(0x7c1);
export const CASE_REF_GDS = ref(0x7c2);
export const OPERATION_ID = "API-ORD-002";

// ---- the store contract (plan D-2 (3)) -------------------------------------------------------------

export type AttemptResultLike = "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
export type CancelOrderState =
  | "PREPARED"
  | "AWAITING_PAYMENT"
  | "CONFIRMED"
  | "PAYMENT_FAILED"
  | "CANCELED"
  | "EXPIRED"
  | "REVIEW_REQUIRED";
export type CancelPurpose =
  | "ENTRY_TICKET_PURCHASE"
  | "GOODS_PURCHASE"
  | "ENTRY_GOODS_PURCHASE"
  | "KARAOKE_PURCHASE";
export type CancelContextLike =
  | {
      kind: "found";
      order: {
        orderRef: string;
        purpose: CancelPurpose;
        state: CancelOrderState;
        attempts: { ref: string; creationResult: AttemptResultLike }[];
        activeBinding: { checkoutAttemptRef: string; checkoutSessionId: string } | null;
      };
    }
  | { kind: "not_found" }
  | { kind: "unavailable" };
export interface CancelContextInput {
  profileRef: string;
  orderRef: string;
}
export interface TransportClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
export type ReadRecordLike =
  | { status: "none" }
  | { status: "replay" }
  | { status: "reused" }
  | { status: "unavailable" };
export type RecordLike =
  | { status: "recorded" }
  | { status: "replay"; result: unknown }
  | { status: "reused" }
  | { status: "commit_unknown" }
  | { status: "unavailable" };
export type ReviewLike = {
  reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT" | "GDS_INVENTORY_COUNTER_INCONSISTENT";
  epoch: number;
  status: "opened" | "existing";
  caseRef: string;
  resolved: boolean;
};
export type ReleaseResultLike =
  | { status: "released"; order: unknown; released: Record<string, number> }
  | { status: "already_released"; order: unknown }
  | { status: "reused" }
  | { status: "consistency_review_required"; order: unknown; reviews: ReviewLike[] }
  | { status: "state_conflict"; order: unknown }
  | { status: "payment_check_stale"; order: unknown }
  | { status: "not_found" }
  | { status: "commit_unknown" }
  | { status: "unavailable" };
export interface OrderCancellationStoreLike {
  readCancellationContext(input: CancelContextInput): Promise<CancelContextLike>;
  readTransportRecord(claim: TransportClaimLike): Promise<ReadRecordLike>;
  recordWithoutBusinessUpdate(claim: TransportClaimLike, orderRef: string): Promise<RecordLike>;
  releaseOrderResources(input: ReleaseInputLike): Promise<ReleaseResultLike>;
}

/** The claim the route must hand the store for `orderRef` and `key` (API-IDM-005: params carry the lower-case order_ref). */
export const expectedClaim = (
  orderRef: string,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): TransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: OPERATION_ID,
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: { order_ref: orderRef.toLowerCase() },
    query: {},
    body: {},
  }),
});

export const foundContext = (
  state: CancelOrderState = "PREPARED",
  overrides: Partial<Extract<CancelContextLike, { kind: "found" }>["order"]> = {},
): CancelContextLike => ({
  kind: "found",
  order: {
    orderRef: ORDER_REF,
    purpose: "ENTRY_TICKET_PURCHASE",
    state,
    attempts: [],
    activeBinding: null,
    ...overrides,
  },
});
/** An AWAITING_PAYMENT Order with the one SUCCEEDED Attempt and its active Binding (what the Provider is asked about). */
export const awaitingContext = (
  overrides: Partial<Extract<CancelContextLike, { kind: "found" }>["order"]> = {},
): CancelContextLike =>
  foundContext("AWAITING_PAYMENT", {
    attempts: [{ ref: ATTEMPT_REF, creationResult: "SUCCEEDED" }],
    activeBinding: { checkoutAttemptRef: ATTEMPT_REF, checkoutSessionId: SESSION_ID },
    ...overrides,
  });
const summary = { orderRef: ORDER_REF, state: "CANCELED" };
export const releasedResult = (): ReleaseResultLike => ({
  status: "released",
  order: summary,
  released: { entryAllocations: 1, goodsAllocations: 0, goodsOrderItems: 0 },
});
export const reviewOf = (overrides: Partial<ReviewLike> = {}): ReviewLike => ({
  reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT",
  epoch: 1,
  status: "opened",
  caseRef: CASE_REF_ENT,
  resolved: false,
  ...overrides,
});
export const reviewRequiredResult = (reviews: ReviewLike[] = [reviewOf()]): ReleaseResultLike => ({
  status: "consistency_review_required",
  order: { orderRef: ORDER_REF, state: "PREPARED" },
  reviews,
});

// ---- the recording stand-in of the store ---------------------------------------------------------------

type Name = "context" | "readRecord" | "record" | "release";
export interface RecordingCancellationStore extends OrderCancellationStoreLike {
  readonly calls: {
    context: CancelContextInput[];
    readRecord: TransportClaimLike[];
    record: { claim: TransportClaimLike; orderRef: string }[];
    release: ReleaseInputLike[];
  };
  /** Every call of the four functions by name, in call order. */
  readonly sequence: Name[];
  respond(name: "context", result: CancelContextLike): void;
  respond(name: "readRecord", result: ReadRecordLike): void;
  respond(name: "record", result: RecordLike): void;
  respond(name: "release", result: ReleaseResultLike): void;
  queue(name: "context", ...results: CancelContextLike[]): void;
  queue(name: "readRecord", ...results: ReadRecordLike[]): void;
  queue(name: "record", ...results: RecordLike[]): void;
  queue(name: "release", ...results: ReleaseResultLike[]): void;
  /** Makes one function throw (a repository defect). `undefined` restores it. */
  throws(name: Name, error: Error | undefined): void;
  /** The number of calls of the three functions that write or may write (record, release). */
  writes(): number;
}

export function createRecordingCancellationStore(): RecordingCancellationStore {
  const calls: RecordingCancellationStore["calls"] = {
    context: [],
    readRecord: [],
    record: [],
    release: [],
  };
  const sequence: Name[] = [];
  const current: Record<Name, unknown> = {
    context: foundContext(),
    readRecord: { status: "none" },
    record: { status: "recorded" },
    release: releasedResult(),
  };
  const queued: Record<Name, unknown[]> = { context: [], readRecord: [], record: [], release: [] };
  const failure: Partial<Record<Name, Error>> = {};
  const next = <T>(name: Name): T => {
    sequence.push(name);
    const error = failure[name];
    if (error) throw error;
    return (queued[name].shift() ?? current[name]) as T;
  };
  return {
    calls,
    sequence,
    respond: ((name: Name, result: unknown) => {
      current[name] = result;
    }) as RecordingCancellationStore["respond"],
    queue: ((name: Name, ...results: unknown[]) => {
      queued[name].push(...results);
    }) as RecordingCancellationStore["queue"],
    throws: (name, error) => {
      if (error) failure[name] = error;
      else delete failure[name];
    },
    writes: () => calls.record.length + calls.release.length,
    async readCancellationContext(input) {
      calls.context.push({ profileRef: input.profileRef, orderRef: input.orderRef });
      return structuredClone(next<CancelContextLike>("context"));
    },
    async readTransportRecord(claim) {
      calls.readRecord.push(copyClaim(claim));
      return next<ReadRecordLike>("readRecord");
    },
    async recordWithoutBusinessUpdate(claim, orderRef) {
      calls.record.push({ claim: copyClaim(claim), orderRef });
      return next<RecordLike>("record");
    },
    async releaseOrderResources(input) {
      calls.release.push(copyReleaseInput(input));
      return structuredClone(next<ReleaseResultLike>("release"));
    },
  };
}
const copyClaim = (claim: TransportClaimLike): TransportClaimLike => ({
  principalProfileRef: claim.principalProfileRef,
  operationId: claim.operationId,
  keyDigest: Buffer.from(claim.keyDigest),
  requestDigest: Buffer.from(claim.requestDigest),
});
/**
 * A copy of a release input for the call log. structuredClone turns a Buffer into a plain Uint8Array, which `toEqual` tells apart
 * from the Buffer that `keyDigest()` / `requestDigest()` return, so the digests are put back as Buffers.
 */
const copyReleaseInput = <T>(input: T): T => {
  const copy = structuredClone(input) as {
    idempotency?: { keyDigest?: Uint8Array; requestDigest?: Uint8Array };
  };
  const idem = copy.idempotency;
  if (idem?.keyDigest) idem.keyDigest = Buffer.from(idem.keyDigest);
  if (idem?.requestDigest) idem.requestDigest = Buffer.from(idem.requestDigest);
  return copy as T;
};

/** The Order the owner read answers after a cancellation: CANCELED, with the seven keys of a list item to show. */
export const canceledStored = (
  ownerProfileRef: string = PROFILE_REF,
  orderRef: string = ORDER_REF,
): StoredOrder => ({
  ownerProfileRef,
  order: confirmedRow({
    orderRef,
    state: "CANCELED",
    receiptUrl: null,
    entryTicketRefs: [],
    goodsItemRefs: [],
  }),
  notifications: notificationRead([]),
});

// ---- the rig ----------------------------------------------------------------------------------------

export type OrderCancellationDependency = {
  store: OrderCancellationStoreLike;
  closer: CheckoutPaymentCloser;
};
/** A fully synthetic `orderCancellation` dependency (recording store, scripted closer), for tests that only need the route mounted. */
export function syntheticOrderCancellation() {
  return { store: createRecordingCancellationStore(), closer: createCheckoutClosureDouble() };
}

export interface OrderCancelRigOptions {
  /** Pass no `orderCancellation` dependency to createApp (the route is not mounted, plan Q8-A). */
  readonly omitOrderCancellation?: boolean;
  /** The store (default: a recording stand-in; pass the real repository over a pool for the DB cases). */
  readonly store?: OrderCancellationStoreLike;
  readonly closer?: CheckoutClosureDouble;
  /**
   * PR-L1-2e-4: a production-shaped closer made with the rig's logger (the Stripe adapter of REL-PAY-016 on a double of Stripe), so
   * its provider_call records land in this rig's ordered `records`, inside the request's log correlation. When given it is the
   * port the service calls; `closer` (the scripted double) is then not called. `realCloser` is what was made.
   */
  readonly closerWith?: (logger: RecordingLogger) => CheckoutPaymentCloser;
  /** The reference of the CANCELED Order the default owner read holds (default ORDER_REF). */
  readonly ownerOrderRef?: string;
  /** The owner Order read (default: a recording one that holds the CANCELED Order). */
  readonly owner?: {
    readOwnerOrder: RecordingOwnerOrderStore["readOwnerOrder"];
    listOwnerOrders: RecordingOwnerOrderStore["listOwnerOrders"];
  };
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  readonly rateLimit?: AppRateLimit;
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly subject?: string;
  readonly profileRef?: string;
  /** The logger's log() throws for this event name (a log write failure; nothing is written for it). */
  readonly logThrowsFor?: string;
}

export function orderCancelRig(options: OrderCancelRigOptions = {}) {
  const order: string[] = [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const state = { draining: false, stage3Unavailable: false };
  let principalReads = 0;
  const subject = options.subject ?? SUBJECT;
  const profileRef = options.profileRef ?? PROFILE_REF;
  const store = options.store ?? createRecordingCancellationStore();
  const closer = options.closer ?? createCheckoutClosureDouble();
  const ownerStore = createRecordingOwnerOrderStore([
    canceledStored(profileRef, options.ownerOrderRef),
  ]);
  const owner = options.owner ?? ownerStore;
  const trs: TestRateLimit = createTestRateLimit({ overrides: options.overrides ?? {} });
  const evaluate = trs.store.evaluate.bind(trs.store);
  trs.store.evaluate = async (mode, rules, id) => {
    const stage3 = rules.some((rule) => rule.key.includes("purchase_checkout.resource"));
    order.push(stage3 ? "store:resource" : `store:${mode}`);
    if (state.stage3Unavailable && stage3) throw new RateLimitStoreError("error");
    return evaluate(mode, rules, id);
  };
  const recording = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      const record = JSON.parse(line) as Record<string, unknown>;
      records.push(record);
      order.push(`log:${String(record.event_name)}`);
    },
  );
  const logger: typeof recording = {
    log: (event) => {
      if (options.logThrowsFor !== undefined && event.event_name === options.logThrowsFor) {
        order.push(`log-failed:${event.event_name}`);
        throw new Error("synthetic log write failure");
      }
      recording.log(event);
    },
  };
  const inner: TokenVerifier = options.verifier ?? {
    verify: async (token) => {
      if (token.endsWith("YmFk")) throw new AuthFailure("unauthenticated");
      return { subject };
    },
  };
  const principal =
    options.principal ??
    (() => ({
      directory: { authSubject: subject, emailVerified: true },
      profile: { id: "1", publicRef: profileRef, authSubject: subject },
      roles: [],
    }));
  // The store, the closer and the owner read are wrapped only to put them into the shared call order.
  const wrappedStore: OrderCancellationStoreLike = {
    readCancellationContext: (input) => {
      order.push("store:context");
      return store.readCancellationContext(input);
    },
    readTransportRecord: (claim) => {
      order.push("store:read-record");
      return store.readTransportRecord(claim);
    },
    recordWithoutBusinessUpdate: (claim, orderRef) => {
      order.push("store:record");
      return store.recordWithoutBusinessUpdate(claim, orderRef);
    },
    releaseOrderResources: (input) => {
      order.push("store:release");
      return store.releaseOrderResources(input);
    },
  };
  const realCloser = options.closerWith?.(logger);
  const wrappedCloser: CheckoutPaymentCloser = {
    closeUnpaidCheckout: (request) => {
      order.push("port");
      return (realCloser ?? closer).closeUnpaidCheckout(request);
    },
  };
  const wrappedOwner = {
    readOwnerOrder: (input: Parameters<RecordingOwnerOrderStore["readOwnerOrder"]>[0]) => {
      order.push("store:owner-read");
      return owner.readOwnerOrder(input);
    },
    listOwnerOrders: owner.listOwnerOrders.bind(owner),
  };
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    auth: {
      verifier: {
        verify: async (token: string) => {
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
    rateLimit: options.rateLimit ?? trs.rateLimit,
    publicContent: createRecordingPublicContentStore(),
    // Spread, so that this file compiles before AppDependencies has the fields (PR-L1-2e-3 C4).
    ...{ ownerOrders: wrappedOwner },
    ...(options.omitOrderCancellation
      ? {}
      : { orderCancellation: { store: wrappedStore, closer: wrappedCloser } }),
    ...(options.drain ? { draining: () => state.draining } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  } as unknown as Parameters<typeof createApp>[0]);
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(path.startsWith("http") ? path : `${API}${path}`, init, peer());
  const headersOf = (extra: Record<string, string | undefined>): Record<string, string> => {
    const merged: Record<string, string | undefined> = {
      ...bearer,
      Origin: WEB,
      "Content-Type": "application/json",
      "Idempotency-Key": KEY,
      ...extra,
    };
    return Object.fromEntries(
      Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  };
  const cancelRaw = (
    orderRef: string,
    body: string | Uint8Array<ArrayBuffer>,
    headers: Record<string, string | undefined> = {},
    query = "",
  ): Promise<Response> =>
    send(cancelPath(orderRef, query), { method: "POST", headers: headersOf(headers), body });
  return {
    app,
    trs,
    /** The recording stand-in's inspection API (only meaningful when no `store` option was given). */
    store: store as ReturnType<typeof createRecordingCancellationStore>,
    closer,
    /** The closer made by `closerWith` (undefined when the option was not given). */
    realCloser,
    owner,
    ownerStore,
    order,
    records,
    lines,
    state,
    principalReads: () => principalReads,
    send,
    cancelRaw,
    /** POST /api/v1/self/orders/{orderRef}/cancel with the Bearer token, the Origin and a key. A header set to `undefined` is left out. */
    cancel: (
      orderRef: string,
      headers: Record<string, string | undefined> = {},
      body: unknown = {},
      query = "",
    ) => cancelRaw(orderRef, JSON.stringify(body), headers, query),
    /** The database logger of a pool writes into this rig's ordered log (the lines of `db.transaction.completed` and so on). */
    observe: (pool: Parameters<typeof observeDatabase>[0]) =>
      observeDatabase(pool, { log: (event) => recording.log(event) }),
    /** Stage 3 resource evaluations that reached the store (SEC-ABU-029: one per admitted request). */
    resourceCalls: () =>
      trs.store.calls.filter(
        (call) =>
          call.mode === "admit" &&
          call.rules.some((rule) => rule.key.includes("purchase_checkout.resource")),
      ),
    /** Counter keys of Stage 3 that were written (a refused or skipped Stage 3 writes none). */
    resourceKeys: () =>
      trs.store
        .keys()
        .filter((key) => key.includes("purchase_checkout.resource") && trs.store.count(key) > 0),
  };
}
export type OrderCancelRig = ReturnType<typeof orderCancelRig>;

export const errorOf = async (res: Response) =>
  (
    (await res.json()) as {
      error: { code: string; retryable: boolean; details: unknown; message: string };
    }
  ).error;
export const dataOf = async (res: Response) =>
  ((await res.json()) as { data: Record<string, unknown>; meta: { request_id: string } }).data;

/** The seven keys of an API-ORD-001 item (SPEC-110 §30 Success, §31). */
export const ITEM_KEYS = [
  "created_at",
  "items",
  "order_ref",
  "outcome",
  "purpose",
  "state",
  "total",
].sort();
export const lifecycleOf = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "consistency_review.lifecycle.changed");
export const completionOf = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "http.request.completed");
