// Test rig of the security.fail_closed.triggered cases (PR-A of the control_category work, SPEC-160 v2.7.0 section
// 22.2): createApp with the in-memory rate limit, a stub Principal source and a recording logger that goes through
// the real log schema (createLogger), so a record the schema refuses is a failure of the case. Test only; synthetic
// data only; nothing here is reachable from production code.
//
// Unlike the self profile / eligibility rigs it can (a) omit the rate limit (Stage 1 fail-closed), (b) send a
// request with no socket peer (no Client IP), (c) set the allowed Hosts, and (d) make the logger throw for one
// event name (a log failure must not change the answer).
import { createApp } from "../../../apps/api/src/api/app.ts";
import type { AuthProxy } from "../../../apps/api/src/api/auth-proxy.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../rate-limit/api.ts";
import { createRecordingPublicContentStore } from "./public-read.ts";
import { createRecordingPurchaseEligibilityStore } from "./purchase-eligibility.ts";
import {
  API,
  bearer,
  createRecordingProfileStore,
  principalRow,
  SUBJECT,
  WEB,
} from "./self-profile.ts";

export { API, BAD, bearer, GOOD, principalRow, SUBJECT, WEB } from "./self-profile.ts";

export const FAIL_CLOSED_EVENT = "security.fail_closed.triggered";
/** The Client IP of the rig's default socket peer (documentation range). It must never reach a log. */
export const PEER_IP = "203.0.113.9";
/** A request Origin / Host the API refuses (reserved domain). Its value must never reach a log. */
export const EVIL_ORIGIN = "https://evil.example.invalid";
export const EVIL_HOST = "evil.example.invalid";
export const INTERNAL_OPERATION_KEYS = [
  "HTTP.UNMATCHED_ROUTE",
  "STARTUP.SECURITY_CONFIGURATION",
  "READINESS.SECURITY_CONFIGURATION",
] as const;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface FailClosedRigOptions {
  /** createApp's allowedHosts (the Host check of `/api/v1/*`). */
  readonly allowedHosts?: readonly string[];
  /** Pass no `rateLimit` to createApp: every registered route fails closed in Stage 1. */
  readonly omitRateLimit?: boolean;
  readonly verifier?: TokenVerifier;
  readonly principal?: () => PrincipalRecord;
  readonly overrides?: Record<string, unknown>;
  /** The logger throws for this event name (after the record passed the schema); other events are written. */
  readonly throwOnEvent?: string;
  /** Replaces the recording purchase eligibility store (to inject a fault point). */
  readonly purchaseEligibility?: ReturnType<typeof createRecordingPurchaseEligibilityStore>;
  /** Replaces the recording Profile store (to inject a fault point). */
  readonly profiles?: ReturnType<typeof createRecordingProfileStore>;
  /** Mounts the `/auth/*` transport (PR-B, TC-OBS-SEC-010-006): createAuthProxy with a transport double. */
  readonly authProxy?: AuthProxy;
}
export interface FailClosedRig {
  readonly app: ReturnType<typeof createApp>;
  readonly trs: TestRateLimit;
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  /** The `security.fail_closed.triggered` records, in order. */
  failClosed(): Record<string, unknown>[];
  /** The `http.request.completed` records, in order. */
  completed(): Record<string, unknown>[];
  /** Sends a request. `withPeer: false` sends none (no Client IP can be derived). */
  send(
    path: string,
    init?: RequestInit,
    options?: { readonly withPeer?: boolean },
  ): Promise<Response>;
  /** Clears the records, between two requests of one case. */
  reset(): void;
}

export function failClosedRig(options: FailClosedRigOptions = {}): FailClosedRig {
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const trs = createTestRateLimit({ overrides: options.overrides ?? {} });
  const recording = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const logger = options.throwOnEvent
    ? Object.freeze({
        log(event: Parameters<typeof recording.log>[0]) {
          recording.log(event);
          if (event.event_name === options.throwOnEvent) throw new Error("synthetic log failure");
        },
      })
    : recording;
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
    auth: { verifier: inner, store: { findByAuthSubject: async () => principal() } },
    ...(options.omitRateLimit ? {} : { rateLimit: trs.rateLimit }),
    profiles: options.profiles ?? createRecordingProfileStore(),
    purchaseEligibility: options.purchaseEligibility ?? createRecordingPurchaseEligibilityStore(),
    publicContent: createRecordingPublicContentStore(),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
    ...(options.authProxy ? { authProxy: options.authProxy } : {}),
  });
  return {
    app,
    trs,
    records,
    lines,
    failClosed: () => records.filter((record) => record.event_name === FAIL_CLOSED_EVENT),
    completed: () => records.filter((record) => record.event_name === "http.request.completed"),
    send: async (path, init, sendOptions) =>
      app.request(
        path.startsWith("http") ? path : `${API}${path}`,
        init,
        sendOptions?.withPeer === false ? undefined : peer(PEER_IP),
      ),
    reset: () => {
      records.length = 0;
      lines.length = 0;
    },
  };
}

/** The request of an authenticated client of the Web origin (state-changing requests need the Origin). */
export const authenticated = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...bearer,
  Origin: WEB,
  "Content-Type": "application/json",
  ...extra,
});
