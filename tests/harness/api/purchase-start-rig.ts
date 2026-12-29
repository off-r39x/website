// Test double and rigs for API-PUR-ENTRY-001 (PR-L1-2d) and API-PUR-CART-001 (PR-L1-2d-2). Test only: a recording
// EntryPurchaseStore (the stand-in of the repository of PR-L1-2c), a recording CartPurchaseStore (the stand-in of
// acquirePurchaseAllocationsAndCreateOrder of PR-L1-2c-2), and two createApp rigs built like eligibilityRig (tests/harness/api/purchase-
// eligibility.ts): `purchaseStartRig` (every dependency a recording double, no database) and `purchaseStartDbApp`
// (the real repositories of PR-L1-2b / 2c on a real PostgreSQL 17 pool; the Principal source is a stub that names a
// real row). Both pass the `purchaseStart` dependency `{ entryPurchases, cartPurchases, eligibility, checkout }`
// (PR-L1-2d-2 plan D-5: `cartPurchases` is the fourth, required member).
// The store inputs are declared here; the store results are derived from the production ports (EntryPurchaseStore,
// CartPurchaseStore in services/purchase-start.ts), so a status the port adds, renames or reshapes (such as
// `total_over_limit`, BR-SAL-011) is type-checked in every test that answers it (PR #159 review).
// Synthetic data only; nothing here is reachable from production code (production-no-tests).
import { type AppRateLimit, createApp } from "../../../apps/api/src/api/app.ts";
import type {
  CartPurchaseStore,
  EntryPurchaseStore,
} from "../../../apps/api/src/api/services/purchase-start.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { RateLimitStoreError } from "../../../packages/security/src/index.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import {
  type CheckoutActivationDouble,
  type CheckoutActivator,
  createCheckoutActivationDouble,
} from "./checkout-activation-double.ts";
import { createRecordingPublicContentStore } from "./public-read.ts";
import {
  createRecordingPurchaseEligibilityStore,
  ENTRY_REF,
  GOODS_REF,
  type RecordingPurchaseEligibilityStore,
  ref,
} from "./purchase-eligibility.ts";
import { API, bearer, PROFILE_REF, principalRow, SUBJECT, WEB } from "./self-profile.ts";

export {
  createCheckoutActivationDouble,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
} from "./checkout-activation-double.ts";
export { API, bearer, ENTRY_REF, GOODS_REF, PROFILE_REF, ref, SUBJECT, WEB };

export const ENTRY_PATH = "/api/v1/self/purchases/entry";
export const CART_PATH = "/api/v1/self/purchases/cart";
/** The Order the store double reports (a synthetic reference). */
export const ORDER_REF = ref(0x51);
/** An Idempotency-Key of 16 to 128 printable ASCII characters (API-IDM-011). */
export const KEY = "synthetic-key-0000000001";

// ---- the store contract (plan D-6 EntryPurchaseStore) ---------------------------------------------

export type PurchaseReasonName =
  | "NOT_PUBLIC_OR_NOT_FOUND"
  | "SALES_NOT_STARTED"
  | "SALES_CLOSED"
  | "SALES_STOPPED"
  | "SOLD_OUT"
  | "INSUFFICIENT_QUANTITY"
  | "PURCHASE_LIMIT_EXCEEDED"
  | "SLOT_UNAVAILABLE"
  | "PAYMENT_WINDOW_TOO_SHORT";
export interface EntryPurchaseStoreInput {
  principalProfileRef: string;
  purchaseCauseKey: string;
  items: { kind: "ENTRY"; offeringRef: string; quantity: number }[];
  idempotency: {
    operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
  };
}
export interface OrderSummaryRow {
  orderRef: string;
  state: string;
  purpose: string;
  currency: string;
  totalAmount: string;
}
/** What the production EntryPurchaseStore port answers (created/replay/existing, reused, rejected, total_over_limit, ...). */
export type EntryPurchaseStoreResult = Awaited<
  ReturnType<EntryPurchaseStore["acquireEntryAllocationAndCreateOrder"]>
>;

export const orderSummary = (overrides: Partial<OrderSummaryRow> = {}): OrderSummaryRow => ({
  orderRef: ORDER_REF,
  state: "PREPARED",
  purpose: "ENTRY_TICKET_PURCHASE",
  currency: "JPY",
  totalAmount: "3000",
  ...overrides,
});
export const created = (): EntryPurchaseStoreResult => ({
  status: "created",
  order: orderSummary(),
});
export const rejectedFor = (
  reasons: PurchaseReasonName[],
  targetRef = ENTRY_REF,
): EntryPurchaseStoreResult => ({
  status: "rejected",
  itemFailures: [{ kind: "ENTRY", targetRef, reasons }],
});

export interface RecordingEntryPurchaseStore {
  /** The inputs the store received, in call order (copies; digests are Uint8Array copies). */
  readonly calls: EntryPurchaseStoreInput[];
  acquireEntryAllocationAndCreateOrder(
    input: EntryPurchaseStoreInput,
  ): Promise<EntryPurchaseStoreResult>;
  /** The result of every call that has no queued result (default: `created`). */
  respond(result: EntryPurchaseStoreResult): void;
  /** Results for the next calls, consumed one per call. */
  queue(...results: EntryPurchaseStoreResult[]): void;
  /** Make every call throw (a repository defect, for the port-never-called and 500 cases). */
  throws(error: Error | undefined): void;
}

export function createRecordingEntryPurchaseStore(): RecordingEntryPurchaseStore {
  const calls: EntryPurchaseStoreInput[] = [];
  const queued: EntryPurchaseStoreResult[] = [];
  let current: EntryPurchaseStoreResult = created();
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
    async acquireEntryAllocationAndCreateOrder(input) {
      calls.push({
        principalProfileRef: input.principalProfileRef,
        purchaseCauseKey: input.purchaseCauseKey,
        items: input.items.map((item) => ({ ...item })),
        idempotency: {
          operationId: input.idempotency.operationId,
          keyDigest: new Uint8Array(input.idempotency.keyDigest),
          requestDigest: new Uint8Array(input.idempotency.requestDigest),
        },
      });
      if (failure) throw failure;
      return structuredClone(queued.shift() ?? current);
    },
  };
}

// ---- the Cart store contract (PR-L1-2d-2 plan D-5 CartPurchaseStore) ----------------------------------

export type CartItemRecord =
  | { kind: "ENTRY"; offeringRef: string; quantity: number }
  | { kind: "GOODS"; goodsRef: string; quantity: number };
export interface CartPurchaseStoreInput {
  principalProfileRef: string;
  purchaseCauseKey: string;
  items: CartItemRecord[];
  idempotency: {
    operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
  };
}
/** What the production CartPurchaseStore port answers. */
export type CartPurchaseStoreResult = Awaited<
  ReturnType<CartPurchaseStore["acquirePurchaseAllocationsAndCreateOrder"]>
>;

export const cartCreated = (purpose = "ENTRY_GOODS_PURCHASE"): CartPurchaseStoreResult => ({
  status: "created",
  order: orderSummary({ purpose }),
});
export const cartRejected = (
  ...failures: { kind: "ENTRY" | "GOODS"; targetRef: string; reasons: PurchaseReasonName[] }[]
): CartPurchaseStoreResult => ({ status: "rejected", itemFailures: failures });

export interface RecordingCartPurchaseStore {
  /** The inputs the store received, in call order (copies; digests are Uint8Array copies). */
  readonly calls: CartPurchaseStoreInput[];
  acquirePurchaseAllocationsAndCreateOrder(
    input: CartPurchaseStoreInput,
  ): Promise<CartPurchaseStoreResult>;
  /** The result of every call that has no queued result (default: `created`, a mixed Cart). */
  respond(result: CartPurchaseStoreResult): void;
  /** Results for the next calls, consumed one per call. */
  queue(...results: CartPurchaseStoreResult[]): void;
  /** Make every call throw (a repository defect: a mixed currency, a 23505), for the port-never-called and 500 cases. */
  throws(error: Error | undefined): void;
}

export function createRecordingCartPurchaseStore(): RecordingCartPurchaseStore {
  const calls: CartPurchaseStoreInput[] = [];
  const queued: CartPurchaseStoreResult[] = [];
  let current: CartPurchaseStoreResult = cartCreated();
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
    async acquirePurchaseAllocationsAndCreateOrder(input) {
      calls.push({
        principalProfileRef: input.principalProfileRef,
        purchaseCauseKey: input.purchaseCauseKey,
        items: input.items.map((item) => ({ ...item })),
        idempotency: {
          operationId: input.idempotency.operationId,
          keyDigest: new Uint8Array(input.idempotency.keyDigest),
          requestDigest: new Uint8Array(input.idempotency.requestDigest),
        },
      });
      if (failure) throw failure;
      return structuredClone(queued.shift() ?? current);
    },
  };
}

// ---- the app ---------------------------------------------------------------------------------------

/**
 * The `purchaseStart` dependency exactly as createApp declares it (AppDependencies["purchaseStart"]), so that a store given
 * to the rig, a recording double or a real repository on a pool, is type-checked against the port contracts
 * (EntryPurchaseStore, CartPurchaseStore, PurchaseEligibilityStore, CheckoutActivator) (PR #138 review).
 */
export type PurchaseStartDependency = NonNullable<Parameters<typeof createApp>[0]["purchaseStart"]>;

/** The API-CHK-001 port of a `purchaseStart` dependency for a test that does not call the Checkout route: it answers nothing. */
export function unusedCheckoutContinuation(): PurchaseStartDependency["checkoutContinuation"] {
  return {
    continueCheckout: async () => {
      throw new Error("the Checkout continuation was not expected to be called");
    },
  };
}

/** A fully synthetic `purchaseStart` dependency (all doubles), for tests that only need the route mounted. */
export function syntheticPurchaseStart() {
  const entryPurchases = createRecordingEntryPurchaseStore();
  const cartPurchases = createRecordingCartPurchaseStore();
  const eligibility = createRecordingPurchaseEligibilityStore();
  const checkout = createCheckoutActivationDouble();
  const checkoutContinuation = unusedCheckoutContinuation();
  return { entryPurchases, cartPurchases, eligibility, checkout, checkoutContinuation };
}

/** The Principal source of a verified Email and a Business Profile (the reference the service must pass on). */
export const principalFor = (
  subject: string,
  profileRef: string,
  profileId = "1",
): PrincipalRecord => ({
  directory: { authSubject: subject, emailVerified: true },
  profile: { id: profileId, publicRef: profileRef, authSubject: subject },
  roles: [],
});

interface AssembleOptions {
  readonly entryPurchases: PurchaseStartDependency["entryPurchases"];
  readonly cartPurchases: PurchaseStartDependency["cartPurchases"];
  readonly eligibility: PurchaseStartDependency["eligibility"];
  readonly checkout: CheckoutActivator;
  /** Pass no `purchaseStart` dependency to createApp (the route is not registered, plan D-7). */
  readonly omitPurchaseStart?: boolean;
  /** Pass no `purchaseEligibility` (ELG) dependency to createApp. */
  readonly omitEligibilityRoute?: boolean;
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

function assemble(options: AssembleOptions) {
  const order: string[] = [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const state = { draining: false, stage3Unavailable: false };
  let principalReads = 0;
  const subject = options.subject ?? SUBJECT;
  const profileRef = options.profileRef ?? PROFILE_REF;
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
  const principal = options.principal ?? (() => principalFor(subject, profileRef));
  // The doubles are wrapped only to put the repository, the pre-check and the port into the shared call order.
  const entryPurchases: PurchaseStartDependency["entryPurchases"] = {
    acquireEntryAllocationAndCreateOrder: (input) => {
      order.push("repository");
      return options.entryPurchases.acquireEntryAllocationAndCreateOrder(input);
    },
  };
  const cartPurchases: PurchaseStartDependency["cartPurchases"] = {
    acquirePurchaseAllocationsAndCreateOrder: (input) => {
      order.push("repository");
      return options.cartPurchases.acquirePurchaseAllocationsAndCreateOrder(input);
    },
  };
  const eligibility: PurchaseStartDependency["eligibility"] = {
    readPurchaseTargets: (input) => {
      order.push("eligibility");
      return options.eligibility.readPurchaseTargets(input);
    },
  };
  const checkout: CheckoutActivator = {
    activate: (request) => {
      order.push("port");
      return options.checkout.activate(request);
    },
  };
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
    rateLimit: options.rateLimit ?? trs.rateLimit,
    publicContent: createRecordingPublicContentStore(),
    ...(options.omitPurchaseStart
      ? {}
      : {
          purchaseStart: {
            entryPurchases,
            cartPurchases,
            eligibility,
            checkout,
            checkoutContinuation: unusedCheckoutContinuation(),
          },
        }),
    ...(options.omitEligibilityRoute ? {} : { purchaseEligibility: eligibility }),
    ...(options.drain ? { draining: () => state.draining } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  } as Parameters<typeof createApp>[0]);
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
    body: string | Uint8Array<ArrayBuffer>,
    headers: Record<string, string | undefined> = {},
    extraPath = "",
  ): Promise<Response> =>
    send(`${ENTRY_PATH}${extraPath}`, { method: "POST", headers: headersOf(headers), body });
  const postCartRaw = (
    body: string | Uint8Array<ArrayBuffer>,
    headers: Record<string, string | undefined> = {},
    extraPath = "",
  ): Promise<Response> =>
    send(`${CART_PATH}${extraPath}`, { method: "POST", headers: headersOf(headers), body });
  return {
    app,
    trs,
    order,
    records,
    lines,
    state,
    principalReads: () => principalReads,
    send,
    postRaw,
    /** POST the Entry purchase path with a JSON body. A header set to `undefined` is left out. */
    post: (body: unknown, headers: Record<string, string | undefined> = {}, extraPath = "") =>
      postRaw(JSON.stringify(body), headers, extraPath),
    postCartRaw,
    /** POST the Cart purchase path (API-PUR-CART-001) with a JSON body. A header set to `undefined` is left out. */
    postCart: (body: unknown, headers: Record<string, string | undefined> = {}, extraPath = "") =>
      postCartRaw(JSON.stringify(body), headers, extraPath),
    /** Stage 3 resource evaluations that reached the store (SEC-ABU-029: one per admitted purchase start). */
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

export interface PurchaseStartRigOptions {
  readonly omitPurchaseStart?: boolean;
  readonly omitEligibilityRoute?: boolean;
  readonly entryStore?: RecordingEntryPurchaseStore;
  readonly cartStore?: RecordingCartPurchaseStore;
  readonly eligibility?: RecordingPurchaseEligibilityStore;
  readonly checkout?: CheckoutActivationDouble;
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  readonly rateLimit?: AppRateLimit;
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly subject?: string;
  readonly profileRef?: string;
  readonly logThrowsFor?: string;
}

/** createApp with the `purchaseStart` dependency made of recording doubles (no database). */
export function purchaseStartRig(options: PurchaseStartRigOptions = {}) {
  const entryStore = options.entryStore ?? createRecordingEntryPurchaseStore();
  const cartStore = options.cartStore ?? createRecordingCartPurchaseStore();
  const eligibility = options.eligibility ?? createRecordingPurchaseEligibilityStore();
  const checkout = options.checkout ?? createCheckoutActivationDouble();
  const built = assemble({
    ...options,
    entryPurchases: entryStore,
    cartPurchases: cartStore,
    eligibility,
    checkout,
  });
  return { ...built, entryStore, cartStore, eligibility, checkout };
}
export type PurchaseStartRig = ReturnType<typeof purchaseStartRig>;

type PurchaseStartDbStores =
  | {
      /** One repository serves both Operations (plan I-3): it must satisfy both store contracts. */
      readonly entryPurchases: PurchaseStartDependency["entryPurchases"] &
        PurchaseStartDependency["cartPurchases"];
      readonly cartPurchases?: undefined;
    }
  | {
      readonly entryPurchases: PurchaseStartDependency["entryPurchases"];
      readonly cartPurchases: PurchaseStartDependency["cartPurchases"];
    };

export type PurchaseStartDbOptions = PurchaseStartDbStores & {
  /** The runtime-role pool (verified TLS). The stores and `eligibility` are the real repositories on it. */
  readonly eligibility: PurchaseStartDependency["eligibility"];
  readonly checkout?: CheckoutActivationDouble;
  readonly overrides?: Record<string, unknown>;
  /** The Auth Subject and the Business Profile reference of the real row the stub Principal names. */
  readonly subject: string;
  readonly profileRef: string;
  readonly profileId: string;
};

/** createApp over the real repositories (built by the caller on a pool) with a stub Principal that names a real row. */
export function purchaseStartDbApp(options: PurchaseStartDbOptions) {
  const checkout = options.checkout ?? createCheckoutActivationDouble();
  const built = assemble({
    entryPurchases: options.entryPurchases,
    cartPurchases: options.cartPurchases ?? options.entryPurchases,
    eligibility: options.eligibility,
    checkout,
    overrides: options.overrides ?? {},
    subject: options.subject,
    profileRef: options.profileRef,
    principal: () => principalFor(options.subject, options.profileRef, options.profileId),
  });
  return { ...built, checkout };
}

export { principalRow };
export const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;
export const dataOf = async (res: Response) =>
  ((await res.json()) as { data: Record<string, unknown>; meta: { request_id: string } }).data;
