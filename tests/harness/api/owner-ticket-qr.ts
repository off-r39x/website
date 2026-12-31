// Test double and rig for API-TKT-003 (PR-L1-5c, SPEC-110 §33, SPEC-150 REL-REC-023, UCR-110-035). Test only: a
// recording OwnerTicketQrStore that behaves like the repository contract (no database, no SQL: the lock, constraint and
// COMMIT behavior is proven on a real PostgreSQL in tests/db), token rows built at run time with the synthetic keyring of
// tests/harness/qr.ts, redaction helpers that never print a payload (TST-DAT-010, TST-TQR-001) and a createApp rig built
// like ownerTicketRig. Synthetic data only; nothing here is reachable from production code. The port type is the one the
// service declares, so that a shape that differs from this harness is a type error.
import { createApp } from "../../../apps/api/src/api/app.ts";
import type { OwnerTicketQrStore } from "../../../apps/api/src/api/services/index.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import {
  issueQrTokenMaterial,
  type QrKeyring,
  type QrSecureRandom,
  qrLookupDigestsForRead,
  recoverQrPayload,
} from "../../../packages/security/src/index.ts";
import { expectSameQr, REDACTED_QR, syntheticQrKeyring } from "../qr.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import { createRecordingOwnerTicketStore, stored } from "./owner-ticket-read.ts";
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

const ref = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** A reference with hex letters, so that `toUpperCase()` changes it. */
export const TICKET_REF = ref(0x7ab);
export const OTHER_TICKET_REF = ref(0x7ac);
export const MISSING_TICKET_REF = ref(0x7ff);
export const OTHER_PROFILE_REF = "00000000-0000-4000-8000-0000000000a4";
export const CASE_REF = ref(0x7c5);
export const TICKET_ID = 7001n;
export const OTHER_TICKET_ID = 7002n;
export const REASON = "TQR_TOKEN_CORRELATION_INCONSISTENT";

export const qrPath = (ticketRef: string, query = ""): string =>
  `/api/v1/self/entry-tickets/${ticketRef}/qr${query}`;

export type TicketStateLike = "VALID" | "USED" | "CANCELED" | "EXPIRED";
export const TERMINAL_STATES = ["USED", "CANCELED", "EXPIRED"] as const;
export interface TokenRowLike {
  lookupDigest: Uint8Array;
  protectedTokenMaterial: Uint8Array;
  protectionKeyVersion: number;
}
export type QrConditionLike =
  | "AEAD_AUTHENTICATION_FAILED"
  | "MALFORMED_ENVELOPE"
  | "LOOKUP_DIGEST_MISMATCH";

// ---- token rows -------------------------------------------------------------------------------------

export const keyringV1 = () => syntheticQrKeyring({ current: 1 });

/** A row as the issue of a Ticket writes it, and the payload it must be restored to. The payload is never stored. */
export function sealedToken(
  keyring: QrKeyring,
  ticketInternalId: bigint = TICKET_ID,
): { payload: string; row: TokenRowLike } {
  const { payload, ...row } = issueQrTokenMaterial(keyring, {
    purpose: "ENTRY",
    ticketInternalId,
  });
  return { payload, row };
}

/** The payload of a row, as the display must answer it. */
export const payloadOf = (
  keyring: QrKeyring,
  row: TokenRowLike,
  ticketInternalId: bigint = TICKET_ID,
): string =>
  recoverQrPayload(keyring, {
    purpose: "ENTRY",
    ticketInternalId,
    protectionKeyVersion: row.protectionKeyVersion,
    protectedTokenMaterial: row.protectedTokenMaterial,
  });

export const digestOf = (keyring: QrKeyring, version: number, payload: string): Uint8Array => {
  const found = qrLookupDigestsForRead(keyring, payload).find((d) => d.version === version);
  if (!found) throw new Error("synthetic keyring has no such read version");
  return found.digest;
};

const flipLast = (bytes: Uint8Array): Uint8Array => {
  const copy = Uint8Array.from(bytes);
  const last = copy.length - 1;
  copy[last] = (copy[last] ?? 0) ^ 1;
  return copy;
};

/** Rows of an allowed key version that cannot be restored, with the REL-REC-023 condition of each. */
export const BROKEN_ROWS: readonly (readonly [
  label: string,
  condition: QrConditionLike,
  breakRow: (keyring: QrKeyring, good: TokenRowLike) => TokenRowLike,
])[] = [
  [
    "a changed authentication tag",
    "AEAD_AUTHENTICATION_FAILED",
    (_k, row) => ({ ...row, protectedTokenMaterial: flipLast(row.protectedTokenMaterial) }),
  ],
  [
    "the material of another Ticket",
    "AEAD_AUTHENTICATION_FAILED",
    (keyring) => sealedToken(keyring, OTHER_TICKET_ID).row,
  ],
  [
    "a truncated envelope",
    "MALFORMED_ENVELOPE",
    (_k, row) => ({ ...row, protectedTokenMaterial: row.protectedTokenMaterial.slice(0, -1) }),
  ],
  [
    "an unknown envelope version byte",
    "MALFORMED_ENVELOPE",
    (_k, row) => ({
      ...row,
      protectedTokenMaterial: Uint8Array.from([2, ...row.protectedTokenMaterial.slice(1)]),
    }),
  ],
  [
    "a changed lookup digest",
    "LOOKUP_DIGEST_MISMATCH",
    (_k, row) => ({ ...row, lookupDigest: flipLast(row.lookupDigest) }),
  ],
  [
    "a lookup digest of another length",
    "LOOKUP_DIGEST_MISMATCH",
    (_k, row) => ({ ...row, lookupDigest: row.lookupDigest.slice(0, 31) }),
  ],
];

// ---- redaction --------------------------------------------------------------------------------------

const PAYLOAD_PATTERN = /r39x1\.(ent|krk)\.[A-Za-z0-9_-]+/g;

/** A copy with every QR payload replaced, so that a failing `toEqual` prints none. */
export function redact<T>(value: T): T {
  if (typeof value === "string") return value.replace(PAYLOAD_PATTERN, REDACTED_QR) as T;
  if (Array.isArray(value)) return value.map(redact) as T;
  if (value instanceof Uint8Array) return "<redacted-bytes>" as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)])) as T;
  return value;
}

const encodings = (bytes: Uint8Array): string[] => {
  const buffer = Buffer.from(bytes);
  return [
    buffer.toString("hex"),
    buffer.toString("base64").replace(/=+$/, ""),
    buffer.toString("base64url"),
    // A byte array serialized by JSON.stringify or printed by util.inspect.
    Array.from(buffer).join(","),
    Array.from(buffer).join(", "),
  ];
};

/** Every form of the payload, its token bytes, the row's digest and material, and the keys (REL-TQR-011). */
export function secretsOf(keyring: QrKeyring, payload: string, row: TokenRowLike): string[] {
  const token = payload.split(".")[2] ?? "";
  const keys = keyring.allowedReadVersions.flatMap((version) => {
    const key = keyring.keyFor(version);
    return [...encodings(key.hmacKey), ...encodings(key.aeadKey)];
  });
  return [
    payload,
    token,
    ...encodings(Buffer.from(token, "base64url")),
    ...encodings(row.lookupDigest),
    ...encodings(row.protectedTokenMaterial),
    ...keys,
    // A truncated copy (a log field holds at most 128 characters) is a leak too.
    token.slice(0, 20),
    Buffer.from(row.lookupDigest).toString("hex").slice(0, 32),
    Buffer.from(row.protectedTokenMaterial).toString("hex").slice(0, 32),
  ];
}

/** Fails without printing the value or the text. */
export function expectAbsent(text: string, secrets: readonly string[], label: string): void {
  const index = secrets.findIndex((secret) => secret.length >= 8 && text.includes(secret));
  if (index >= 0) throw new Error(`${label}: secret value #${index} found (${REDACTED_QR})`);
  if (/r39x1\.(ent|krk)\.[A-Za-z0-9_-]{8,}/.test(text))
    throw new Error(`${label}: a QR payload found (${REDACTED_QR})`);
}

/** Asserts a success answer of the service without ever printing the payload. */
export function expectQrSuccess(
  answer: unknown,
  payload: string,
  ticketRef: string = TICKET_REF,
): void {
  const value = answer as { kind: string; status?: number; data?: Record<string, unknown> };
  if (value.kind !== "success")
    throw new Error(`expected success, got ${JSON.stringify(redact(value))}`);
  if (value.status !== 200 || !value.data) throw new Error("success without status 200 and data");
  const keys = Object.keys(value.data).sort().join(",");
  if (keys !== "qr_payload,state,ticket_ref") throw new Error(`unexpected data keys ${keys}`);
  if (value.data.state !== "VALID" || value.data.ticket_ref !== ticketRef)
    throw new Error("unexpected state or ticket_ref");
  expectSameQr(String(value.data.qr_payload), payload);
}

// ---- the recording store ----------------------------------------------------------------------------

export interface FakeQrTicket {
  ownerProfileRef: string;
  ticketRef: string;
  ticketInternalId: bigint;
  /** The Order is CONFIRMED (SPEC-110 §33: otherwise the Ticket is not found). */
  confirmed: boolean;
  state: TicketStateLike;
  checkedIn: boolean;
  token: TokenRowLike | null;
}
export const fakeTicket = (overrides: Partial<FakeQrTicket> = {}): FakeQrTicket => ({
  ownerProfileRef: PROFILE_REF,
  ticketRef: TICKET_REF,
  ticketInternalId: TICKET_ID,
  confirmed: true,
  state: "VALID",
  checkedIn: false,
  token: null,
  ...overrides,
});

export type QrStoreMethod = "find" | "read" | "provision" | "openCase";
export interface QrStoreInput {
  profileRef: string;
  ticketRef: string;
}

export interface RecordingQrStore extends OwnerTicketQrStore {
  /** Method names in call order. */
  readonly sequence: QrStoreMethod[];
  readonly inputs: QrStoreInput[];
  /** What `issue` returned, one per call, and its property names as returned. */
  readonly issued: TokenRowLike[];
  readonly issuedKeys: string[][];
  /** What `inspect` returned, one per call. */
  readonly inspections: (QrConditionLike | undefined)[];
  /** The Cases this double committed (one per newly opened one). */
  readonly cases: { ticketRef: string; condition: QrConditionLike }[];
  ticket(ticketRef?: string): FakeQrTicket;
  /** The next call of `method` answers this instead of the model. */
  queue(method: QrStoreMethod, result: unknown): void;
  /** Runs once before the next call of `method` (a change between two reads). */
  before(method: QrStoreMethod, hook: () => void): void;
  throws(method: QrStoreMethod, error: Error | undefined): void;
  /** `issue` is called this many times per provision (a retried transaction); the last material is written. */
  attempts: number;
}

export function createRecordingQrStore(initial: FakeQrTicket[] = [fakeTicket()]): RecordingQrStore {
  const tickets = initial.map((ticket) => ({ ...ticket }));
  const sequence: QrStoreMethod[] = [];
  const inputs: QrStoreInput[] = [];
  const issued: TokenRowLike[] = [];
  const issuedKeys: string[][] = [];
  const inspections: (QrConditionLike | undefined)[] = [];
  const cases: RecordingQrStore["cases"] = [];
  const queued = new Map<QrStoreMethod, unknown[]>();
  const hooks = new Map<QrStoreMethod, () => void>();
  const failures = new Map<QrStoreMethod, Error>();
  const owned = (input: QrStoreInput) =>
    tickets.find(
      (t) =>
        t.ticketRef === input.ticketRef && t.ownerProfileRef === input.profileRef && t.confirmed,
    );
  const enter = (method: QrStoreMethod, input: QrStoreInput): { result: unknown } | undefined => {
    sequence.push(method);
    inputs.push({ profileRef: input.profileRef, ticketRef: input.ticketRef });
    const hook = hooks.get(method);
    hooks.delete(method);
    hook?.();
    const failure = failures.get(method);
    if (failure) throw failure;
    const next = queued.get(method);
    return next?.length ? { result: next.shift() } : undefined;
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const store = {
    sequence,
    inputs,
    issued,
    issuedKeys,
    inspections,
    cases,
    attempts: 1,
    ticket(ticketRef: string = TICKET_REF) {
      const found = tickets.find((t) => t.ticketRef === ticketRef);
      if (!found) throw new Error("no such fake ticket");
      return found;
    },
    queue(method: QrStoreMethod, result: unknown) {
      queued.set(method, [...(queued.get(method) ?? []), result]);
    },
    before(method: QrStoreMethod, hook: () => void) {
      hooks.set(method, hook);
    },
    throws(method: QrStoreMethod, error: Error | undefined) {
      if (error) failures.set(method, error);
      else failures.delete(method);
    },
    async findOwnerTicket(input: QrStoreInput) {
      const override = enter("find", input);
      if (override) return override.result as never;
      return { kind: owned(input) ? "found" : "not_found" } as never;
    },
    async readOwnerTicketQr(input: QrStoreInput) {
      const override = enter("read", input);
      if (override) return override.result as never;
      const t = owned(input);
      if (!t) return { kind: "not_found" } as never;
      return {
        kind: "found",
        ticketInternalId: t.ticketInternalId,
        state: t.state,
        checkedIn: t.checkedIn,
        activeToken: t.token ? copy(t.token) : null,
      } as never;
    },
    async provisionEntryQrToken(input: QrStoreInput & { issue: () => TokenRowLike }) {
      const override = enter("provision", input);
      const t = owned(input);
      if (override) return override.result as never;
      if (!t) return { kind: "not_found" } as never;
      if (t.state !== "VALID" || t.checkedIn)
        return { kind: "ticket_state", state: t.state, checkedIn: t.checkedIn } as never;
      let material: TokenRowLike | undefined;
      for (let i = 0; i < store.attempts; i++) {
        const made = input.issue();
        issuedKeys.push(Object.keys(made).sort());
        material = copy(made);
        issued.push(material);
      }
      if (t.token) return { kind: "active", token: copy(t.token), created: false } as never;
      if (!material) throw new Error("issue was not called");
      t.token = copy(material);
      return { kind: "active", token: copy(material), created: true } as never;
    },
    async openQrTokenCorrelationCase(
      input: QrStoreInput & { inspect: (token: TokenRowLike) => QrConditionLike | undefined },
    ) {
      const override = enter("openCase", input);
      if (override) return override.result as never;
      const t = owned(input);
      if (!t) return { kind: "not_found" } as never;
      if (t.state !== "VALID" || t.checkedIn)
        return { kind: "ticket_state", state: t.state, checkedIn: t.checkedIn } as never;
      if (!t.token) return { kind: "no_active_token" } as never;
      const condition = input.inspect(copy(t.token));
      inspections.push(condition);
      if (condition === undefined) return { kind: "recovered", token: copy(t.token) } as never;
      const action = cases.some((c) => c.ticketRef === t.ticketRef) ? "DEDUPE" : "OPEN";
      if (action === "OPEN") cases.push({ ticketRef: t.ticketRef, condition });
      return { kind: "review", caseRef: CASE_REF, action } as never;
    },
  };
  return store as unknown as RecordingQrStore;
}

// ---- the rig ----------------------------------------------------------------------------------------

export interface QrRigOptions {
  /** Pass no `ownerTicketQr` dependency to createApp (API-TKT-003 fails closed: 503). */
  readonly omitQr?: boolean;
  readonly store?: RecordingQrStore;
  readonly keyring?: QrKeyring;
  readonly random?: QrSecureRandom;
  readonly principal?: () => PrincipalRecord;
  readonly overrides?: Record<string, unknown>;
  /** The logger's log() throws for this event name (a log write failure; nothing is written for it). */
  readonly logThrowsFor?: string;
}

export function qrRig(options: QrRigOptions = {}) {
  const lines: string[] = [];
  const records: Record<string, unknown>[] = [];
  const attempted: string[] = [];
  let principalReads = 0;
  const store = options.store ?? createRecordingQrStore();
  const keyring = options.keyring ?? keyringV1();
  const trs: TestRateLimit = createTestRateLimit({ overrides: options.overrides ?? {} });
  const recording = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const logger: typeof recording = {
    log: (event) => {
      attempted.push(event.event_name);
      if (event.event_name === options.logThrowsFor) throw new Error("synthetic log write failure");
      recording.log(event);
    },
  };
  const verifier: TokenVerifier = {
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
    ownerTickets: createRecordingOwnerTicketStore([stored({ ticketRef: TICKET_REF })]),
    // Spread, so that this file compiles before AppDependencies has `ownerTicketQr` (PR-L1-5c).
    ...(options.omitQr
      ? {}
      : {
          ownerTicketQr: {
            store,
            keyring,
            ...(options.random ? { random: options.random } : {}),
          },
        }),
  });
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(`${API}${path}`, init, peer());
  return {
    app,
    store,
    keyring,
    trs,
    lines,
    records,
    attempted,
    principalReads: () => principalReads,
    events: (name: string) => records.filter((record) => record.event_name === name),
    send,
    /** GET /api/v1/self/entry-tickets/{ticketRef}/qr{query} (API-TKT-003). */
    qr: (ticketRef: string = TICKET_REF, query = "", headers: Record<string, string> = bearer) =>
      send(qrPath(ticketRef, query), { headers }),
  };
}

/** The body without what is per request: `meta` and the error's `request_id`; payloads are redacted. */
export const withoutMeta = async (res: Response) => {
  const { meta: _meta, ...rest } = (await res.json()) as Record<string, unknown>;
  const error = rest.error as Record<string, unknown> | undefined;
  if (error !== undefined) {
    const { request_id: _requestId, ...errorRest } = error;
    return redact({ ...rest, error: errorRest });
  }
  return redact(rest);
};

/** The status and error of a refused request. The body must hold no `data` and no payload. */
export async function refusal(res: Response) {
  const text = await res.text();
  expectAbsent(text, [], `the ${res.status} body`);
  const body = JSON.parse(text) as {
    data?: unknown;
    error: { code: string; retryable: boolean; details: unknown };
  };
  if (body.data !== undefined) throw new Error(`a ${res.status} answer carries data`);
  return {
    status: res.status,
    code: body.error.code,
    retryable: body.error.retryable,
    details: body.error.details,
  };
}

/** The payload of a 200 answer, after the shape of §33 is checked; never printed. */
export async function payloadFrom(res: Response, ticketRef: string = TICKET_REF): Promise<string> {
  if (res.status !== 200) {
    const text = (await res.text()).replace(PAYLOAD_PATTERN, REDACTED_QR);
    throw new Error(`expected 200, got ${res.status} ${text}`);
  }
  const body = (await res.json()) as {
    data: Record<string, unknown>;
    meta: { request_id: string };
  };
  if (Object.keys(body).sort().join(",") !== "data,meta") throw new Error("unexpected envelope");
  const keys = Object.keys(body.data).sort().join(",");
  if (keys !== "qr_payload,state,ticket_ref") throw new Error(`unexpected data keys ${keys}`);
  if (body.data.ticket_ref !== ticketRef || body.data.state !== "VALID")
    throw new Error("unexpected ticket_ref or state");
  if (body.meta.request_id !== res.headers.get("X-Request-Id"))
    throw new Error("request_id differs from the header");
  const payload = String(body.data.qr_payload);
  if (!/^r39x1\.ent\.[A-Za-z0-9_-]{43}$/.test(payload)) throw new Error("not an Entry payload");
  return payload;
}
