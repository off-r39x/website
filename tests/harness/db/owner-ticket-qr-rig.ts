// PR-L1-5c test rig for API-TKT-003 over a real database (SPEC-110 §33, UCR-110-035): createApp with a QR store on the
// app_api_runtime role and a synthetic keyring, the in-memory rate limit (fresh per app, so no counter is shared), a
// stub Principal source naming a real Business Profile row, and the application log captured as records. Answers are
// reduced to status, code, key set and a payload hash, so that no assertion can print a QR payload (TST-TQR-001).
// Test only; nothing here is reachable from production code.
import { createApp } from "../../../apps/api/src/api/app.ts";
import type { OwnerTicketQrStore } from "../../../apps/api/src/api/services/index.ts";
import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import type { QrKeyring, QrSecureRandom } from "../../../packages/security/src/index.ts";
import { createTestRateLimit, peer } from "../rate-limit/api.ts";
import { payloadHash, type QrOwner } from "./owner-ticket-qr-fixtures.ts";

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const BEARER = "Bearer e30.e30.c2ln";

export const qrPath = (ticketRef: string, query = "") =>
  `/api/v1/self/entry-tickets/${ticketRef}/qr${query}`;

export type QrAnswer = {
  status: number;
  code: string | undefined;
  details: unknown;
  retryable: unknown;
  /** The keys of `data`, sorted, when there is data. */
  dataKeys: string[] | undefined;
  state: unknown;
  ticketRef: unknown;
  /** SHA-256 of `data.qr_payload`. */
  hash: string | undefined;
  /** The payload itself, only for what needs it (searching the database). Never pass it to `expect`. */
  payload: string | undefined;
  /** True when the body holds anything shaped like a QR payload. */
  holdsPayload: boolean;
  cacheControl: string | null;
  pragma: string | null;
};

export async function answerOf(res: Response): Promise<QrAnswer> {
  const text = await res.text();
  const body = JSON.parse(text) as {
    data?: Record<string, unknown>;
    error?: { code: string; details: unknown; retryable: unknown };
  };
  const payload = typeof body.data?.qr_payload === "string" ? body.data.qr_payload : undefined;
  return {
    status: res.status,
    code: body.error?.code,
    details: body.error?.details,
    retryable: body.error?.retryable,
    dataKeys: body.data ? Object.keys(body.data).sort() : undefined,
    state: body.data?.state,
    ticketRef: body.data?.ticket_ref,
    hash: payload === undefined ? undefined : payloadHash(payload),
    payload,
    holdsPayload: /r39x1\.(ent|krk)\./.test(text),
    cacheControl: res.headers.get("Cache-Control"),
    pragma: res.headers.get("Pragma"),
  };
}

export type QrLogRecord = Record<string, unknown>;

export interface QrAppOptions {
  readonly store: OwnerTicketQrStore;
  readonly keyring: QrKeyring;
  readonly random?: QrSecureRandom;
  /** Records of every app built with the same array are collected in it. */
  readonly lines?: string[];
}

/** An app signed in as `owner` with the QR dependencies of `options`. */
export function qrApp(owner: QrOwner, options: QrAppOptions) {
  const lines = options.lines ?? [];
  const principal: PrincipalRecord = {
    directory: { authSubject: owner.authSubject, emailVerified: true },
    profile: { id: owner.id, publicRef: owner.ref, authSubject: owner.authSubject },
    roles: [],
  };
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: createTestRateLimit().rateLimit,
    logger: createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, (line) => {
      lines.push(line);
    }),
    auth: {
      verifier: { verify: async () => ({ subject: owner.authSubject }) },
      store: { findByAuthSubject: async () => principal },
    },
    ownerTicketQr: {
      store: options.store,
      keyring: options.keyring,
      ...(options.random ? { random: options.random } : {}),
    },
  });
  return {
    lines,
    send: (ticketRef: string, query = "") =>
      app.request(
        `${API}${qrPath(ticketRef, query)}`,
        { headers: { Authorization: BEARER } },
        peer(),
      ),
    async get(ticketRef: string, query = ""): Promise<QrAnswer> {
      return answerOf(await this.send(ticketRef, query));
    },
  };
}

export const recordsOf = (lines: readonly string[]): QrLogRecord[] =>
  lines.map((line) => JSON.parse(line) as QrLogRecord);

export const eventsOf = (lines: readonly string[], name: string): QrLogRecord[] =>
  recordsOf(lines).filter((record) => record.event_name === name);
