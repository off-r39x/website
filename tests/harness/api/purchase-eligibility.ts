// Test double and rig for API-PUR-ELG-001 (PR-L1-2b). Test only: a recording PurchaseEligibilityStore, its
// DI fault injection (SPEC-170 TST-FLT: FP.DB.*; PURCHASE.* are this harness's own injection points, not
// SPEC-170 Fault Points) and a createApp rig built like selfProfileRig. Synthetic data only; nothing here is
// reachable from production code.
//
// The store contract below is declared by PR-L1-2b C1 from the plan's repository section (C3): the plan names
// the columns, this file names the fields (camelCase, as the other repositories do). The repository tests in
// tests/db/l1-2b-purchase-eligibility-repository.test.ts assert the same field names. The port is declared
// here, not imported, because the production type does not exist before C3 / C4.
import { createApp } from "../../../apps/api/src/api/app.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import { createRecordingPublicContentStore } from "./public-read.ts";
import {
  API,
  bearer,
  GOOD,
  type PrincipalKind,
  principalRow,
  SUBJECT,
  WEB,
} from "./self-profile.ts";

export type { PrincipalKind };
export { API, bearer, GOOD, principalRow, SUBJECT, WEB };

export const ELIGIBILITY_PATH = "/api/v1/self/purchases/eligibility";
export const ref = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const ENTRY_REF = ref(0x11);
export const GOODS_REF = ref(0x12);
export const KARAOKE_REF = ref(0x13);
export const MISSING_REF = ref(0x1f);
/** A foreign Profile's marker: it must never reach a response or a log. */
export const OTHER_PROFILE_MARKER = ref(0x99);

type SaleControl = "ENABLED" | "SUSPENDED";
export interface EntryTargetRow {
  publicRef: string;
  /** The read unit price as a decimal string (UCR-030-006: the pre-check sums unit price x quantity, SEC-ABU-029). */
  unitAmount: string;
  saleControlState: SaleControl;
  salesCapacity: number;
  heldQuantity: number;
  committedQuantity: number;
  purchaseLimit: number;
  salesNotStarted: boolean;
  salesClosed: boolean;
  /** The Profile's own Allocations in state HELD. */
  ownHeldQuantity: number;
  /** The Profile's own Allocations in state COMMITTED. */
  ownCommittedQuantity: number;
}
export interface GoodsTargetRow {
  publicRef: string;
  /** The read unit price as a decimal string (UCR-030-006). */
  unitAmount: string;
  saleControlState: SaleControl;
  purchaseLimit: number;
  salesNotStarted: boolean;
  salesClosed: boolean;
  ownHeldQuantity: number;
  ownCommittedQuantity: number;
  /** null: the Goods Inventory row is missing (DB-GDS-001 violated): not determinable. */
  inventory: { saleableCapacity: number; heldQuantity: number; committedQuantity: number } | null;
}
export interface KaraokeTargetRow {
  publicRef: string;
  slotState: "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";
  paymentWindowTooShort: boolean;
  saleControlState: SaleControl;
  salesNotStarted: boolean;
  salesClosed: boolean;
  purchaseLimit: number;
  ownActiveHoldCount: number;
  ownConfirmedReservationCount: number;
}
export interface PurchaseTargetsInput {
  authSubject: string;
  entryRefs: readonly string[];
  goodsRefs: readonly string[];
  karaokeRefs: readonly string[];
}
export type PurchaseTargetsRead =
  | {
      status: "ok";
      entries: EntryTargetRow[];
      goods: GoodsTargetRow[];
      karaoke: KaraokeTargetRow[];
    }
  | { status: "profile_missing" }
  | { status: "unavailable" };

/** An Entry Offering inside its period, ENABLED, with room and no own consumption. */
export const entryRow = (overrides: Partial<EntryTargetRow> = {}): EntryTargetRow => ({
  publicRef: ENTRY_REF,
  unitAmount: "1000",
  saleControlState: "ENABLED",
  salesCapacity: 10,
  heldQuantity: 0,
  committedQuantity: 0,
  purchaseLimit: 4,
  salesNotStarted: false,
  salesClosed: false,
  ownHeldQuantity: 0,
  ownCommittedQuantity: 0,
  ...overrides,
});
export const goodsRow = (overrides: Partial<GoodsTargetRow> = {}): GoodsTargetRow => ({
  publicRef: GOODS_REF,
  unitAmount: "1000",
  saleControlState: "ENABLED",
  purchaseLimit: 4,
  salesNotStarted: false,
  salesClosed: false,
  ownHeldQuantity: 0,
  ownCommittedQuantity: 0,
  inventory: { saleableCapacity: 10, heldQuantity: 0, committedQuantity: 0 },
  ...overrides,
});
export const karaokeRow = (overrides: Partial<KaraokeTargetRow> = {}): KaraokeTargetRow => ({
  publicRef: KARAOKE_REF,
  slotState: "AVAILABLE",
  paymentWindowTooShort: false,
  saleControlState: "ENABLED",
  salesNotStarted: false,
  salesClosed: false,
  purchaseLimit: 1,
  ownActiveHoldCount: 0,
  ownConfirmedReservationCount: 0,
  ...overrides,
});

export type PurchaseFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "PURCHASE.PROFILE_MISSING"
  | "PURCHASE.STORE_THROWS"
  | "PURCHASE.STATEMENT_TIMEOUT";

export interface RecordingPurchaseEligibilityStore {
  readonly calls: PurchaseTargetsInput[];
  readPurchaseTargets(input: PurchaseTargetsInput): Promise<PurchaseTargetsRead>;
  inject(point: PurchaseFaultPoint | undefined): void;
  /** Replaces the rows the stub holds (copies). */
  set(rows: {
    entries?: EntryTargetRow[];
    goods?: GoodsTargetRow[];
    karaoke?: KaraokeTargetRow[];
  }): void;
}

/**
 * A stub that behaves like the repository contract: it returns only the rows whose ref was asked for, of the
 * kind asked for (an unknown ref, or a ref of another kind, has no row), and never writes.
 */
export function createRecordingPurchaseEligibilityStore(
  initial: {
    entries?: EntryTargetRow[];
    goods?: GoodsTargetRow[];
    karaoke?: KaraokeTargetRow[];
  } = { entries: [entryRow()], goods: [goodsRow()], karaoke: [karaokeRow()] },
): RecordingPurchaseEligibilityStore {
  let entries: EntryTargetRow[] = [];
  let goods: GoodsTargetRow[] = [];
  let karaoke: KaraokeTargetRow[] = [];
  const calls: PurchaseTargetsInput[] = [];
  let fault: PurchaseFaultPoint | undefined;
  const set: RecordingPurchaseEligibilityStore["set"] = (rows) => {
    entries = (rows.entries ?? []).map((row) => structuredClone(row));
    goods = (rows.goods ?? []).map((row) => structuredClone(row));
    karaoke = (rows.karaoke ?? []).map((row) => structuredClone(row));
  };
  set(initial);
  return {
    calls,
    set,
    inject: (point) => {
      fault = point;
    },
    async readPurchaseTargets(input): Promise<PurchaseTargetsRead> {
      calls.push({
        authSubject: input.authSubject,
        entryRefs: [...input.entryRefs],
        goodsRefs: [...input.goodsRefs],
        karaokeRefs: [...input.karaokeRefs],
      });
      if (fault === "PURCHASE.STORE_THROWS") throw new Error("synthetic purchase store failure");
      // The store throws SQLSTATE 57014 (the statement reached statement_timeout). The real repository answers
      // { status: "unavailable" } for it since UCR-110-017; throwing here keeps the HTTP boundary's common
      // classification (errorFromException, 503) under test after the route stopped converting it itself.
      if (fault === "PURCHASE.STATEMENT_TIMEOUT")
        throw Object.assign(new Error("synthetic purchase store failure"), { code: "57014" });
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      if (fault === "PURCHASE.PROFILE_MISSING") return { status: "profile_missing" };
      return {
        status: "ok",
        entries: entries.filter((row) => input.entryRefs.includes(row.publicRef)),
        goods: goods.filter((row) => input.goodsRefs.includes(row.publicRef)),
        karaoke: karaoke.filter((row) => input.karaokeRefs.includes(row.publicRef)),
      };
    },
  };
}

export interface EligibilityRigOptions {
  /** Pass no `purchaseEligibility` dependency to createApp (fail-closed case). */
  readonly omitStore?: boolean;
  readonly store?: RecordingPurchaseEligibilityStore;
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  /** createApp's drain switch; the rig's `state.draining` is read per request. */
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
}
export interface EligibilityRig {
  readonly app: ReturnType<typeof createApp>;
  readonly store: RecordingPurchaseEligibilityStore;
  readonly trs: TestRateLimit;
  readonly order: string[];
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  readonly state: { draining: boolean };
  principalReads(): number;
  send(path: string, init?: RequestInit): Promise<Response>;
  /** POST the eligibility path with a raw string body (so duplicate keys and malformed JSON can be sent). */
  postRaw(
    body: string | Uint8Array<ArrayBuffer>,
    headers?: Record<string, string>,
  ): Promise<Response>;
  /** POST the eligibility path with a JSON-serialised body. */
  post(body: unknown, headers?: Record<string, string>): Promise<Response>;
}

export function eligibilityRig(options: EligibilityRigOptions = {}): EligibilityRig {
  const order: string[] = [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const state = { draining: false };
  let principalReads = 0;
  const store = options.store ?? createRecordingPurchaseEligibilityStore();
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
    ...(options.omitStore ? {} : { purchaseEligibility: store }),
    ...(options.drain ? { draining: () => state.draining } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(path.startsWith("http") ? path : `${API}${path}`, init, peer());
  const postRaw: EligibilityRig["postRaw"] = (body, headers = {}) =>
    send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { ...bearer, Origin: WEB, "Content-Type": "application/json", ...headers },
      body,
    });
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
    postRaw,
    post: (body, headers) => postRaw(JSON.stringify(body), headers),
  };
}

/** One request item of the HTTP body. */
export const requestItem = (
  kind: "ENTRY" | "GOODS" | "KARAOKE",
  targetRef: string,
  quantity = 1,
): { kind: string; target_ref: string; requested_quantity: number } => ({
  kind,
  target_ref: targetRef,
  requested_quantity: quantity,
});

/** The three present targets and one missing ref, in an input order that is not the kind order. */
export const mixedBody = () => ({
  items: [
    requestItem("KARAOKE", KARAOKE_REF),
    requestItem("ENTRY", MISSING_REF),
    requestItem("GOODS", GOODS_REF),
    requestItem("ENTRY", ENTRY_REF),
  ],
});

export const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;
