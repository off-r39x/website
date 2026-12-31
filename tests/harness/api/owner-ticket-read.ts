// Test double and rig for API-TKT-001 / API-TKT-002 (PR-L1-5b, SPEC-110 §33, UCR-110-034). Test only: a recording
// OwnerEntryTicketReadStore, its DI fault injection (SPEC-170 TST-FLT: FP.DB.*; TICKET.* are this harness's own
// injection points, not SPEC-170 Fault Points) and a createApp rig built like ownerOrderRig. Synthetic data only;
// nothing here is reachable from production code. The port type is the one the service declares (plan step C4), so that
// a shape that differs from this harness is a type error.
import { z } from "zod";
import { createApp } from "../../../apps/api/src/api/app.ts";
import {
  type CursorBinding,
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type { OwnerEntryTicketReadStore } from "../../../apps/api/src/api/services/index.ts";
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
  PROFILE_REF,
  type PrincipalKind,
  principalRow,
  SUBJECT,
  WEB,
} from "./self-profile.ts";

export type { PrincipalKind };
export { API, bearer, PROFILE_REF, principalRow, SUBJECT, WEB };

export const ref = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const LIST_PATH = "/api/v1/self/entry-tickets";
export const listPath = (query = ""): string => `${LIST_PATH}${query}`;
export const ticketPath = (ticketRef: string, query = ""): string =>
  `${LIST_PATH}/${ticketRef}${query}`;
/** A reference with hex letters, so that `toUpperCase()` changes it. */
export const TICKET_REF = ref(0x7ab);
export const MISSING_TICKET_REF = ref(0x7ff);
export const ORDER_REF = ref(0x501);
export const OFFERING_REF = ref(0x511);
export const OTHER_PROFILE_REF = "00000000-0000-4000-8000-0000000000a4";
export const ISSUED_AT = "2026-12-01T01:02:03.456Z";
export const CHECKED_IN_AT = "2026-12-20T03:04:05.678Z";

export type TicketStateLike = "VALID" | "USED" | "CANCELED" | "EXPIRED";
export interface OwnerTicketRowLike {
  ticketRef: string;
  state: TicketStateLike;
  /** Milliseconds, UTC, `...Z`. */
  issuedAt: string;
  orderRef: string;
  offering: { offeringRef: string; name: string };
}
export type OwnerTicketListRowLike = OwnerTicketRowLike & {
  /** Microseconds, UTC, `...ffffffZ`: the sort key the cursor carries. */
  sortKey: string;
};
export type OwnerTicketDetailRowLike = OwnerTicketRowLike & {
  checkIn: { checkedInAt: string } | null;
};
export interface OwnerTicketListInputLike {
  profileRef: string;
  after: { issuedAt: string; ticketRef: string } | undefined;
  limit: number;
}
export interface OwnerTicketReadInputLike {
  profileRef: string;
  ticketRef: string;
}
export type OwnerTicketListLike =
  | { kind: "listed"; tickets: OwnerTicketListRowLike[]; hasMore: boolean }
  | { kind: "unavailable" };
export type OwnerTicketReadLike =
  | { kind: "found"; ticket: OwnerTicketDetailRowLike }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export const sortKeyOf = (issuedAt: string): string => issuedAt.replace(/Z$/, "000Z");

export const ticketRow = (
  overrides: Partial<OwnerTicketDetailRowLike> = {},
): OwnerTicketDetailRowLike => ({
  ticketRef: TICKET_REF,
  state: "VALID",
  issuedAt: ISSUED_AT,
  orderRef: ORDER_REF,
  offering: { offeringRef: OFFERING_REF, name: "synthetic-entry-ticket" },
  checkIn: null,
  ...overrides,
});

/** The wire item (SPEC-110 §33, five keys) of a row. */
export const itemData = (row: OwnerTicketRowLike) => ({
  ticket_ref: row.ticketRef,
  state: row.state,
  offering: { offering_ref: row.offering.offeringRef, name: row.offering.name },
  order_ref: row.orderRef,
  issued_at: row.issuedAt,
});
/** The wire detail (the item and `check_in`). */
export const detailData = (row: OwnerTicketDetailRowLike) => ({
  ...itemData(row),
  check_in: row.checkIn === null ? null : { checked_in_at: row.checkIn.checkedInAt },
});

export interface StoredTicket {
  ownerProfileRef: string;
  row: OwnerTicketDetailRowLike;
}
export const stored = (
  overrides: Partial<OwnerTicketDetailRowLike> = {},
  ownerProfileRef: string = PROFILE_REF,
): StoredTicket => ({ ownerProfileRef, row: ticketRow(overrides) });

export type OwnerTicketFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "TICKET.STORE_THROWS"
  | "TICKET.STATEMENT_TIMEOUT";

export interface RecordingOwnerTicketStore extends OwnerEntryTicketReadStore {
  readonly listCalls: OwnerTicketListInputLike[];
  readonly readCalls: OwnerTicketReadInputLike[];
  listOwnerEntryTickets(input: OwnerTicketListInputLike): Promise<OwnerTicketListLike>;
  readOwnerEntryTicket(input: OwnerTicketReadInputLike): Promise<OwnerTicketReadLike>;
  inject(point: OwnerTicketFaultPoint | undefined): void;
  set(tickets: StoredTicket[]): void;
}

/**
 * A stub that behaves like the repository contract: the owner is part of both lookups (another Profile's Ticket and a
 * missing one are both `not_found`), the list is in `sortKey` desc, `ticketRef` desc order after `input.after`, and it
 * never writes.
 */
export function createRecordingOwnerTicketStore(
  initial: StoredTicket[] = [stored()],
): RecordingOwnerTicketStore {
  let tickets: StoredTicket[] = [];
  let fault: OwnerTicketFaultPoint | undefined;
  const listCalls: OwnerTicketListInputLike[] = [];
  const readCalls: OwnerTicketReadInputLike[] = [];
  const set = (next: StoredTicket[]) => {
    tickets = next.map((ticket) => structuredClone(ticket));
  };
  set(initial);
  const fail = (): "unavailable" | undefined => {
    if (fault === "TICKET.STORE_THROWS") throw new Error("synthetic ticket store failure");
    if (fault === "TICKET.STATEMENT_TIMEOUT")
      throw Object.assign(new Error("synthetic ticket store failure"), { code: "57014" });
    return fault === "FP.DB.INSIDE_STATEMENT" ? "unavailable" : undefined;
  };
  return {
    listCalls,
    readCalls,
    set,
    inject: (point) => {
      fault = point;
    },
    async listOwnerEntryTickets(input): Promise<OwnerTicketListLike> {
      listCalls.push({
        profileRef: input.profileRef,
        after: input.after === undefined ? undefined : { ...input.after },
        limit: input.limit,
      });
      if (fail()) return { kind: "unavailable" };
      const rows = tickets
        .filter((ticket) => ticket.ownerProfileRef === input.profileRef)
        .map(({ row }) => {
          const { checkIn: _checkIn, ...rest } = row;
          return { ...rest, sortKey: sortKeyOf(row.issuedAt) };
        })
        .filter(
          (row) =>
            input.after === undefined ||
            row.sortKey < input.after.issuedAt ||
            (row.sortKey === input.after.issuedAt && row.ticketRef < input.after.ticketRef),
        )
        .sort((a, b) =>
          a.sortKey === b.sortKey
            ? a.ticketRef < b.ticketRef
              ? 1
              : -1
            : a.sortKey < b.sortKey
              ? 1
              : -1,
        );
      return {
        kind: "listed",
        tickets: structuredClone(rows.slice(0, input.limit)),
        hasMore: rows.length > input.limit,
      };
    },
    async readOwnerEntryTicket(input): Promise<OwnerTicketReadLike> {
      readCalls.push({ profileRef: input.profileRef, ticketRef: input.ticketRef });
      if (fail()) return { kind: "unavailable" };
      const found = tickets.find(
        (ticket) =>
          ticket.row.ticketRef === input.ticketRef && ticket.ownerProfileRef === input.profileRef,
      );
      return found ? { kind: "found", ticket: structuredClone(found.row) } : { kind: "not_found" };
    },
  };
}

/** The cursor's one sort key is the microsecond UTC instant of `issued_at`. */
export const MICRO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** The cursor definition of API-TKT-001: the Operation ID and the key shape are authenticated (API-QRY-005). */
export const ticketListCursor = defineListCursor({
  operationId: "API-TKT-001",
  keys: z.tuple([z.string().regex(MICRO_UTC)]),
});
export const LIST_KEY = syntheticCursorKey(13, 1);
/** The query without `limit` / `cursor`, plus the caller's Business Profile. */
export const listBinding = (profileRef: string = PROFILE_REF): CursorBinding =>
  listCursorBinding({ limit: 30 }, { profile_ref: profileRef });
export const issueTicketCursor = (
  position: { sortKey: string; ticketRef: string },
  profileRef: string = PROFILE_REF,
  key: CursorKey = LIST_KEY,
): string =>
  ticketListCursor.encode(
    key,
    { keys: [position.sortKey], publicRef: position.ticketRef },
    listBinding(profileRef),
  );

export interface OwnerTicketRigOptions {
  /** Pass no `ownerTickets` dependency to createApp (fail-closed case). */
  readonly omitStore?: boolean;
  readonly store?: RecordingOwnerTicketStore;
  readonly principal?: () => PrincipalRecord;
  readonly verifier?: TokenVerifier;
  readonly overrides?: Record<string, unknown>;
  /** Pass no `listCursorKey` to createApp (API-TKT-001 fails closed: 503, INF-SEC-007). */
  readonly omitCursorKey?: boolean;
  readonly cursorKey?: CursorKey;
}
export interface OwnerTicketRig {
  readonly app: ReturnType<typeof createApp>;
  readonly store: RecordingOwnerTicketStore;
  readonly trs: TestRateLimit;
  readonly lines: string[];
  principalReads(): number;
  send(path: string, init?: RequestInit): Promise<Response>;
  /** GET /api/v1/self/entry-tickets{query} (API-TKT-001). */
  list(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/self/entry-tickets/{ticketRef}{query} (API-TKT-002). */
  get(ticketRef: string, query?: string, headers?: Record<string, string>): Promise<Response>;
}

export function ownerTicketRig(options: OwnerTicketRigOptions = {}): OwnerTicketRig {
  const lines: string[] = [];
  let principalReads = 0;
  const store = options.store ?? createRecordingOwnerTicketStore();
  const trs = createTestRateLimit({ overrides: options.overrides ?? {} });
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
    },
  );
  const verifier: TokenVerifier = options.verifier ?? {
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
      verifier,
      store: {
        findByAuthSubject: async () => {
          principalReads += 1;
          return principal();
        },
      },
    },
    rateLimit: trs.rateLimit,
    publicContent: createRecordingPublicContentStore(),
    ...(options.omitStore ? {} : { ownerTickets: store }),
    ...(options.omitCursorKey ? {} : { listCursorKey: options.cursorKey ?? LIST_KEY }),
  });
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(`${API}${path}`, init, peer());
  return {
    app,
    store,
    trs,
    lines,
    principalReads: () => principalReads,
    send,
    list: (query = "", headers = bearer) => send(listPath(query), { headers }),
    get: (ticketRef, query = "", headers = bearer) =>
      send(ticketPath(ticketRef, query), { headers }),
  };
}

export const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;

/** The body without what is per request: `meta` and the error's `request_id`. */
export const withoutMeta = async (res: Response) => {
  const { meta: _meta, ...rest } = (await res.json()) as Record<string, unknown>;
  const error = rest.error as Record<string, unknown> | undefined;
  if (error !== undefined) {
    const { request_id: _requestId, ...errorRest } = error;
    return { ...rest, error: errorRest };
  }
  return rest;
};
