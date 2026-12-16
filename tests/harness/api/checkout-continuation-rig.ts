// Test doubles and one createApp rig for API-CHK-001 (PR-L1-3c, SPEC-110 section 29) and for the Checkout activator of a
// purchase start (SPEC-110 section 28, section 29). Test only; nothing here is reachable from production code
// (production-no-tests).
//
// The service under test is the production `createCheckoutActivationService` (apps/api/src/api/services/checkout-activation.ts,
// PR-L1-3c C4-c). It does not exist before C4, so the rig loads it by a path that is a variable: until then every case that
// needs it fails with "cannot find module" (an implementation that is missing), and this file still type-checks. The
// contract the rig relies on is the plan's (ref/planning/20261215-l1-3c-checkout-api.md, "C4-c" and "C4-e"):
//   createCheckoutActivationService({ attempts, noop, creator, lookup, webOrigin, monotonicNow, logger })
//     -> { activate(request), continueCheckout({ orderRef, principalProfileRef, claim }) }
// and createApp({ purchaseStart: { entryPurchases, cartPurchases, eligibility, checkout, checkoutContinuation } }). The loader's
// one cast is the only place that names the module's shape; once C4 has landed it can become a static import.
//
// The 3b repository (prepare / record / bind) is a recording double here that returns scripted results of the real types
// exported by @off-r39x/db. Where a case is about a real database, tests/harness/db/checkout-api.ts builds the real thing.
import { type AppRateLimit, createApp } from "../../../apps/api/src/api/app.ts";
import { keyDigest, requestDigest } from "../../../apps/api/src/api/middleware/idempotency.ts";
import type {
  CheckoutSessionRequest,
  CheckoutSessionResult,
  PaymentCheckoutCreator,
  PaymentLookup,
} from "../../../packages/application/src/index.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import type {
  BindCheckoutInput,
  CheckoutAttemptPrepare,
  CheckoutAttemptRecord,
  CheckoutBind,
  CheckoutProviderRequestSnapshot,
  PrepareCheckoutAttemptInput,
  RecordCheckoutAttemptResultInput,
} from "../../../packages/db/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { RateLimitStoreError } from "../../../packages/security/src/index.ts";
import { createFakeMonotonicClock, type FakeMonotonicClock } from "../clock/monotonic.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import {
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
} from "./checkout-activation-double.ts";
import {
  confirmedRow,
  createRecordingOwnerOrderStore,
  karaokeRow,
  notificationRead,
  type OwnerOrderRowLike,
  type RecordingOwnerOrderStore,
  type StoredOrder,
} from "./owner-order-detail.ts";
import { createRecordingPublicContentStore } from "./public-read.ts";
import {
  createRecordingPurchaseEligibilityStore,
  type RecordingPurchaseEligibilityStore,
} from "./purchase-eligibility.ts";
import {
  createRecordingCartPurchaseStore,
  createRecordingEntryPurchaseStore,
  ENTRY_PATH,
  type RecordingCartPurchaseStore,
  type RecordingEntryPurchaseStore,
} from "./purchase-start-rig.ts";
import { API, bearer, PROFILE_REF, principalRow, SUBJECT, WEB } from "./self-profile.ts";

export {
  API,
  bearer,
  ENTRY_PATH,
  PROFILE_REF,
  principalRow,
  SUBJECT,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
  WEB,
};

/** The logger the service writes to (the shape createLogger returns). */
export type Logger = ReturnType<typeof createLogger>;
export const ref = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const checkoutPath = (orderRef: string, query = ""): string =>
  `/api/v1/self/orders/${orderRef}/checkout${query}`;
/** An Idempotency-Key of 16 to 128 printable ASCII characters (API-IDM-011). */
export const KEY = "synthetic-key-0000000001";
export const OTHER_KEY = "synthetic-key-0000000002";
export const OPERATION_ID = "API-CHK-001";
export const ORDER_REF = ref(0x801);
export const OTHER_ORDER_REF = ref(0x802);
export const MISSING_ORDER_REF = ref(0x8ff);
export const ATTEMPT_REF = ref(0x811);
export const OTHER_ATTEMPT_REF = ref(0x812);
export const BUSINESS_CAUSE_REF = ref(0x821);
export const SESSION_ID = "cs_test_synthetic0000000000000001";
/** The synthetic PUBLIC_WEB_ORIGIN of the service; the redirect URL of an Order is this plus /purchase/orders/{order_ref}. */
export const WEB_ORIGIN = "https://web.example.com";
export const returnUrlOf = (orderRef: string): string =>
  `${WEB_ORIGIN}/purchase/orders/${orderRef}`;
/** The first value of the fake monotonic clock; the call deadline of a start is this + 30 s. */
export const CLOCK_START = 1_000_000;
export const CALL_DEADLINE_MS = CLOCK_START + 30_000;
export const URL_RETURN_DEADLINE_MS = CLOCK_START + 120_000;
export const ATTEMPT_KEY = "r39x-checkout-00000000-0000-4000-8000-000000000811";
export const OPERATION = { PURCHASE_ENTRY: "API-PUR-ENTRY-001", PURCHASE_CART: "API-PUR-CART-001" };

// ---- scripted results of the real types ---------------------------------------------------------------

export const snapshotOf = (
  overrides: Partial<CheckoutProviderRequestSnapshot> = {},
): CheckoutProviderRequestSnapshot => ({
  idempotencyKey: ATTEMPT_KEY,
  orderRef: ORDER_REF,
  attemptRef: ATTEMPT_REF,
  currency: "JPY",
  lineItems: [{ name: "Synthetic Entry Ticket", unitAmount: 3000, quantity: 2 }],
  expiresAt: 1_900_000_000,
  businessCauseRef: BUSINESS_CAUSE_REF,
  ...overrides,
});
type Start = Extract<CheckoutAttemptPrepare, { status: "start" }>;
export const startResult = (
  mode: Start["mode"] = "created",
  overrides: Partial<Start> = {},
): CheckoutAttemptPrepare => ({
  status: "start",
  mode,
  attemptRef: ATTEMPT_REF,
  request: snapshotOf(),
  providerCallDeadlineMs: CALL_DEADLINE_MS,
  ...overrides,
});
export const activeResult = (
  overrides: Partial<Extract<CheckoutAttemptPrepare, { status: "active" }>> = {},
): CheckoutAttemptPrepare => ({
  status: "active",
  orderRef: ORDER_REF,
  attemptRef: ATTEMPT_REF,
  sessionId: SESSION_ID,
  paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE,
  usable: true,
  urlReturnDeadlineMs: URL_RETURN_DEADLINE_MS,
  ...overrides,
});
export const boundResult = (
  overrides: Partial<Extract<CheckoutBind, { status: "bound" }>> = {},
): CheckoutBind => ({
  status: "bound",
  orderRef: ORDER_REF,
  paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE,
  urlReturnDeadlineMs: URL_RETURN_DEADLINE_MS,
  ...overrides,
});
export const succeeded = (
  overrides: Partial<Extract<CheckoutSessionResult, { kind: "SUCCEEDED" }>> = {},
): CheckoutSessionResult => ({
  kind: "SUCCEEDED",
  sessionId: SESSION_ID,
  url: SYNTHETIC_CHECKOUT_URL,
  createdAt: 1_899_999_000,
  expiresAt: 1_900_000_000,
  amountTotal: 6000,
  currency: "JPY",
  livemode: false,
  invocations: 1,
  ...overrides,
});
export const failedCreation = (
  kind: "TEMPORARY_FAILURE" | "BLOCKED" | "UNKNOWN_RESULT",
  errorCode: Extract<CheckoutSessionResult, { errorCode: string }>["errorCode"],
  invocations: number,
): CheckoutSessionResult => ({ kind, errorCode, invocations });
export const foundSession = (
  overrides: Partial<
    Extract<Awaited<ReturnType<PaymentLookup["checkout"]>>, { kind: "FOUND" }>
  > = {},
): Awaited<ReturnType<PaymentLookup["checkout"]>> => ({
  kind: "FOUND",
  id: SESSION_ID,
  status: "open",
  paymentStatus: "unpaid",
  url: SYNTHETIC_CHECKOUT_URL,
  ...overrides,
});

// ---- a scripted function that records its calls -------------------------------------------------------

type Next<R> = R | Error | (() => R | Promise<R>);
interface Scripted<I, R> {
  readonly calls: I[];
  respond(result: R): void;
  queue(...results: Next<R>[]): void;
  /** Every call throws `error` (a defect of the dependency). `undefined` restores it. */
  throws(error: Error | undefined): void;
}
function scripted<I, R>(
  name: string,
  trace: string[],
  initial: R,
  copy: (input: I) => I = (input) => structuredClone(input),
): Scripted<I, R> & { call(input: I): Promise<R> } {
  const calls: I[] = [];
  const queued: Next<R>[] = [];
  let current = initial;
  let failure: Error | undefined;
  return {
    calls,
    respond: (result) => {
      current = result;
    },
    queue: (...results) => {
      queued.push(...results);
    },
    throws: (error) => {
      failure = error;
    },
    async call(input) {
      calls.push(copy(input));
      trace.push(name);
      if (failure) throw failure;
      const next = queued.length > 0 ? (queued.shift() as Next<R>) : current;
      if (next instanceof Error) throw next;
      const value = typeof next === "function" ? await (next as () => R | Promise<R>)() : next;
      trace.push(`${name}:resolved`);
      return structuredClone(value);
    },
  };
}
const copyWithDigests = <T>(input: T): T => {
  const copy = structuredClone(input) as {
    idempotency?: { keyDigest?: Uint8Array; requestDigest?: Uint8Array };
  };
  const idem = copy.idempotency;
  if (idem?.keyDigest) idem.keyDigest = Buffer.from(idem.keyDigest);
  if (idem?.requestDigest) idem.requestDigest = Buffer.from(idem.requestDigest);
  return copy as T;
};

// ---- the 3b repository's three functions --------------------------------------------------------------

export interface RecordingAttempts {
  prepareCheckoutAttempt(input: PrepareCheckoutAttemptInput): Promise<CheckoutAttemptPrepare>;
  recordCheckoutAttemptResult(
    input: RecordCheckoutAttemptResultInput,
  ): Promise<CheckoutAttemptRecord>;
  bindCheckoutAndAwaitPayment(input: BindCheckoutInput): Promise<CheckoutBind>;
  readonly prepare: Scripted<PrepareCheckoutAttemptInput, CheckoutAttemptPrepare>;
  readonly record: Scripted<RecordCheckoutAttemptResultInput, CheckoutAttemptRecord>;
  readonly bind: Scripted<BindCheckoutInput, CheckoutBind>;
}
export function createRecordingAttempts(trace: string[]): RecordingAttempts {
  const prepare = scripted<PrepareCheckoutAttemptInput, CheckoutAttemptPrepare>(
    "prepare",
    trace,
    startResult(),
    copyWithDigests,
  );
  const record = scripted<RecordCheckoutAttemptResultInput, CheckoutAttemptRecord>(
    "record",
    trace,
    { status: "recorded" },
  );
  const bind = scripted<BindCheckoutInput, CheckoutBind>("bind", trace, boundResult());
  return {
    prepare,
    record,
    bind,
    prepareCheckoutAttempt: (input) => prepare.call(input),
    recordCheckoutAttemptResult: (input) => record.call(input),
    bindCheckoutAndAwaitPayment: (input) => bind.call(input),
  };
}

// ---- the NOOP record (API-IDM-004) of a re-used Checkout ---------------------------------------------

export interface NoopClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
export type NoopRecordLike =
  | { status: "recorded" }
  | { status: "replay"; result: unknown }
  | { status: "reused" }
  | { status: "commit_unknown" }
  | { status: "unavailable" };
export interface RecordingNoop {
  recordWithoutBusinessUpdate(claim: NoopClaimLike, orderRef: string): Promise<NoopRecordLike>;
  readonly record: Scripted<{ claim: NoopClaimLike; orderRef: string }, NoopRecordLike>;
}
export function createRecordingNoop(trace: string[]): RecordingNoop {
  const record = scripted<{ claim: NoopClaimLike; orderRef: string }, NoopRecordLike>(
    "noop",
    trace,
    { status: "recorded" },
    (input) => ({
      orderRef: input.orderRef,
      claim: {
        principalProfileRef: input.claim.principalProfileRef,
        operationId: input.claim.operationId,
        keyDigest: Buffer.from(input.claim.keyDigest),
        requestDigest: Buffer.from(input.claim.requestDigest),
      },
    }),
  );
  return {
    record,
    recordWithoutBusinessUpdate: (claim, orderRef) => record.call({ claim, orderRef }),
  };
}

/** The claim the service must hand the NOOP record for `orderRef` and `key` (API-IDM-005: params carry the lower-case order_ref). */
export const expectedClaim = (
  orderRef: string,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): NoopClaimLike => ({
  principalProfileRef: profileRef,
  operationId: OPERATION_ID,
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: { order_ref: orderRef.toLowerCase() },
    query: {},
    body: {},
  }),
});
/** The `idempotency` input of prepare for `orderRef` and `key` (digests only). */
export const expectedIdempotency = (orderRef: string, key: string = KEY) => {
  const { keyDigest: k, requestDigest: r } = expectedClaim(orderRef, key);
  return { operationId: "API-CHK-001" as const, keyDigest: k, requestDigest: r };
};

// ---- the Provider ports -------------------------------------------------------------------------------

export interface RecordingCreator extends PaymentCheckoutCreator {
  readonly create: Scripted<
    { request: CheckoutSessionRequest; deadlineAt: number | undefined },
    CheckoutSessionResult
  >;
  /** Runs when the creator is called, before it answers (look at the world at call time: no open transaction). */
  onCall(hook: (() => void | Promise<void>) | undefined): void;
}
export function createRecordingCreator(trace: string[]): RecordingCreator {
  let hook: (() => void | Promise<void>) | undefined;
  const create = scripted<
    { request: CheckoutSessionRequest; deadlineAt: number | undefined },
    CheckoutSessionResult
  >("creator", trace, succeeded());
  return {
    create,
    onCall: (next) => {
      hook = next;
    },
    async createCheckoutSession(request, options) {
      if (hook) await hook();
      return create.call({ request, deadlineAt: options?.deadlineAt });
    },
  };
}
export interface RecordingLookup extends PaymentLookup {
  readonly lookups: Scripted<string, Awaited<ReturnType<PaymentLookup["checkout"]>>>;
}
export function createRecordingLookup(trace: string[]): RecordingLookup {
  const lookups = scripted<string, Awaited<ReturnType<PaymentLookup["checkout"]>>>(
    "lookup",
    trace,
    foundSession(),
    (id) => id,
  );
  return {
    lookups,
    checkout: (id) => lookups.call(id),
    refund: async () => {
      throw new Error("API-CHK-001 never looks up a refund");
    },
  };
}

// ---- the service loader -------------------------------------------------------------------------------

export interface ContinueRequest {
  orderRef: string;
  principalProfileRef: string;
  claim: { operationId: "API-CHK-001"; keyDigest: Uint8Array; requestDigest: Uint8Array };
}
export interface CheckoutServiceLike {
  activate(request: { orderRef: string; principalProfileRef: string }): Promise<
    | {
        kind: "active";
        orderState: "AWAITING_PAYMENT";
        checkout: { url: string; paymentDeadline: string; reused: boolean };
      }
    | {
        kind: "failed";
        code:
          | "STATE_CONFLICT"
          | "CONSISTENCY_REVIEW_REQUIRED"
          | "STRIPE_TEMPORARY_FAILURE"
          | "DATABASE_TEMPORARY_FAILURE";
      }
  >;
  continueCheckout(request: ContinueRequest): Promise<unknown>;
}
export interface CheckoutServiceDeps {
  attempts: Pick<
    RecordingAttempts,
    "prepareCheckoutAttempt" | "recordCheckoutAttemptResult" | "bindCheckoutAndAwaitPayment"
  >;
  noop: Pick<RecordingNoop, "recordWithoutBusinessUpdate">;
  creator: PaymentCheckoutCreator;
  lookup: PaymentLookup;
  webOrigin: string;
  monotonicNow: () => number;
  logger: Logger;
}
const SERVICE_MODULE = "../../../apps/api/src/api/services/checkout-activation.ts";
/** The production service (it does not exist before PR-L1-3c C4-c: the import then fails with a missing module). */
export async function createCheckoutService(
  deps: CheckoutServiceDeps,
): Promise<CheckoutServiceLike> {
  const module = (await import(/* @vite-ignore */ SERVICE_MODULE)) as {
    createCheckoutActivationService?: (deps: CheckoutServiceDeps) => CheckoutServiceLike;
  };
  if (typeof module.createCheckoutActivationService !== "function")
    throw new Error("createCheckoutActivationService is not exported by the service module");
  return module.createCheckoutActivationService(deps);
}

// ---- the owner Order read -----------------------------------------------------------------------------

const orderRow = (
  orderRef: string,
  overrides: Partial<OwnerOrderRowLike> = {},
): OwnerOrderRowLike => confirmedRow({ orderRef, state: "PREPARED", ...overrides });
export const ownedOrder = (
  orderRef: string = ORDER_REF,
  ownerProfileRef: string = PROFILE_REF,
  overrides: Partial<OwnerOrderRowLike> = {},
): StoredOrder => ({
  ownerProfileRef,
  order: orderRow(orderRef, overrides),
  notifications: notificationRead([]),
});
export const ownedKaraokeOrder = (
  orderRef: string = ORDER_REF,
  ownerProfileRef: string = PROFILE_REF,
): StoredOrder => ({
  ownerProfileRef,
  order: karaokeRow({ orderRef, state: "PREPARED" }),
  notifications: notificationRead([]),
});

// ---- the rig ------------------------------------------------------------------------------------------

/** What the app is built from: the production service over these dependencies, behind createApp (doubles or real repositories). */
export interface CheckoutAppParts {
  readonly attempts: CheckoutServiceDeps["attempts"];
  readonly noop: CheckoutServiceDeps["noop"];
  readonly creator: PaymentCheckoutCreator;
  readonly lookup: PaymentLookup;
  readonly entryPurchases: unknown;
  readonly cartPurchases: unknown;
  readonly eligibility: unknown;
  readonly owner: {
    readOwnerOrder: RecordingOwnerOrderStore["readOwnerOrder"];
    listOwnerOrders: RecordingOwnerOrderStore["listOwnerOrders"];
  };
  readonly clock: FakeMonotonicClock;
  /** Shared call order (the doubles of the scripted functions write into it). */
  readonly trace?: string[];
  /** Pass no `purchaseStart` dependency to createApp (the route is not registered, plan Q4 = A). */
  readonly omitPurchaseStart?: boolean;
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  readonly rateLimit?: AppRateLimit;
  readonly subject?: string;
  readonly profileRef?: string;
  readonly logThrowsFor?: string;
  /** createApp's drain switch; `state.draining` is read per request. */
  readonly drain?: boolean;
}

export async function assembleCheckoutApp(parts: CheckoutAppParts) {
  const trace = parts.trace ?? [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const state = { stage3Unavailable: false, draining: false };
  let principalReads = 0;
  const subject = parts.subject ?? SUBJECT;
  const profileRef = parts.profileRef ?? PROFILE_REF;
  const { clock, owner } = parts;
  const trs: TestRateLimit = createTestRateLimit({ overrides: parts.overrides ?? {} });
  const evaluate = trs.store.evaluate.bind(trs.store);
  trs.store.evaluate = async (mode, rules, id) => {
    const stage3 = rules.some((rule) => rule.key.includes("purchase_checkout.resource"));
    trace.push(stage3 ? "store:resource" : `store:${mode}`);
    if (state.stage3Unavailable && stage3) throw new RateLimitStoreError("error");
    return evaluate(mode, rules, id);
  };
  const recording = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      const record = JSON.parse(line) as Record<string, unknown>;
      records.push(record);
      trace.push(`log:${String(record.event_name)}`);
    },
  );
  const logger: Logger = {
    log: (event) => {
      if (parts.logThrowsFor !== undefined && event.event_name === parts.logThrowsFor) {
        trace.push(`log-failed:${event.event_name}`);
        throw new Error("synthetic log write failure");
      }
      recording.log(event);
    },
  };
  const service = await createCheckoutService({
    attempts: parts.attempts,
    noop: parts.noop,
    creator: parts.creator,
    lookup: parts.lookup,
    webOrigin: WEB_ORIGIN,
    monotonicNow: clock.now,
    logger,
  });
  const inner: TokenVerifier = parts.verifier ?? {
    verify: async (token) => {
      if (token.endsWith("YmFk")) throw new AuthFailure("unauthenticated");
      return { subject };
    },
  };
  const principal =
    parts.principal ??
    (() => ({
      directory: { authSubject: subject, emailVerified: true },
      profile: { id: "1", publicRef: profileRef, authSubject: subject },
      roles: [],
    }));
  const wrappedOwner = {
    readOwnerOrder: (input: Parameters<RecordingOwnerOrderStore["readOwnerOrder"]>[0]) => {
      trace.push("owner-read");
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
          trace.push("verify");
          return inner.verify(token);
        },
      },
      store: {
        findByAuthSubject: async () => {
          principalReads += 1;
          trace.push("db");
          return principal();
        },
      },
    },
    rateLimit: parts.rateLimit ?? trs.rateLimit,
    publicContent: createRecordingPublicContentStore(),
    // Spread, so that this file compiles before AppDependencies has `checkoutContinuation` (PR-L1-3c C4-d).
    ...{ ownerOrders: wrappedOwner },
    ...(parts.omitPurchaseStart
      ? {}
      : {
          purchaseStart: {
            entryPurchases: parts.entryPurchases,
            cartPurchases: parts.cartPurchases,
            eligibility: parts.eligibility,
            checkout: service,
            checkoutContinuation: service,
          },
        }),
    ...(parts.drain ? { draining: () => state.draining } : {}),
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
  const postRaw = (
    orderRef: string,
    body: string,
    headers: Record<string, string | undefined> = {},
    query = "",
  ): Promise<Response> =>
    send(checkoutPath(orderRef, query), { method: "POST", headers: headersOf(headers), body });
  const postEntry = (
    body: unknown,
    headers: Record<string, string | undefined> = {},
  ): Promise<Response> =>
    send(ENTRY_PATH, { method: "POST", headers: headersOf(headers), body: JSON.stringify(body) });
  return {
    app,
    service,
    trs,
    clock,
    trace,
    records,
    lines,
    state,
    principalReads: () => principalReads,
    send,
    postRaw,
    /** POST /api/v1/self/purchases/entry (API-PUR-ENTRY-001), whose Checkout activator is the service under test. */
    postEntry,
    /** POST /api/v1/self/orders/{orderRef}/checkout with the Bearer token, the Origin and a key. A header set to `undefined` is left out. */
    post: (
      orderRef: string,
      headers: Record<string, string | undefined> = {},
      body: unknown = {},
      query = "",
    ) => postRaw(orderRef, JSON.stringify(body), headers, query),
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
    /** The records of one canonical event. */
    eventsOf: (name: string) => records.filter((record) => record.event_name === name),
  };
}

export interface CheckoutRigOptions {
  /** Pass no `purchaseStart` dependency to createApp (the route is not registered, plan Q4 = A). */
  readonly omitPurchaseStart?: boolean;
  /** The Orders the owner-safe read answers (default: ORDER_REF of the signed-in Profile, PREPARED). */
  readonly orders?: readonly StoredOrder[];
  readonly clock?: FakeMonotonicClock;
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  readonly rateLimit?: AppRateLimit;
  readonly subject?: string;
  readonly profileRef?: string;
  readonly logThrowsFor?: string;
  readonly drain?: boolean;
}

/** The production service and createApp over recording doubles of the 3b repository, the NOOP record and the Stripe ports (no database). */
export async function checkoutRig(options: CheckoutRigOptions = {}) {
  const trace: string[] = [];
  const profileRef = options.profileRef ?? PROFILE_REF;
  const clock = options.clock ?? createFakeMonotonicClock(CLOCK_START);
  const attempts = createRecordingAttempts(trace);
  const noop = createRecordingNoop(trace);
  const creator = createRecordingCreator(trace);
  const lookup = createRecordingLookup(trace);
  const entryStore = createRecordingEntryPurchaseStore();
  const cartStore = createRecordingCartPurchaseStore();
  const eligibility = createRecordingPurchaseEligibilityStore();
  const ownerStore = createRecordingOwnerOrderStore(
    (options.orders ?? [ownedOrder(ORDER_REF, profileRef)]).map((stored) =>
      structuredClone(stored),
    ),
  );
  const built = await assembleCheckoutApp({
    attempts,
    noop,
    creator,
    lookup,
    entryPurchases: entryStore,
    cartPurchases: cartStore,
    eligibility,
    owner: ownerStore,
    clock,
    trace,
    ...options,
  });
  return {
    ...built,
    attempts,
    noop,
    creator,
    lookup,
    entryStore,
    cartStore,
    eligibility,
    ownerStore,
    /** How many store functions that may write were called (prepare, record, bind, noop). */
    writes: () =>
      attempts.prepare.calls.length +
      attempts.record.calls.length +
      attempts.bind.calls.length +
      noop.record.calls.length,
  };
}
export type CheckoutRig = Awaited<ReturnType<typeof checkoutRig>>;

export const errorOf = async (res: Response) =>
  (
    (await res.json()) as {
      error: { code: string; retryable: boolean; details: unknown; message: string };
    }
  ).error;
export const dataOf = async (res: Response) =>
  ((await res.json()) as { data: Record<string, unknown>; meta: { request_id: string } }).data;
/** The body of a Checkout answer: the three keys of SPEC-110 section 29 and nothing else. */
export const checkoutBody = (
  orderRef: string,
  reused: boolean,
  paymentDeadline: string = SYNTHETIC_PAYMENT_DEADLINE,
  url: string = SYNTHETIC_CHECKOUT_URL,
) => ({
  order_ref: orderRef,
  state: "AWAITING_PAYMENT",
  checkout: { url, payment_deadline: paymentDeadline, reused },
});
