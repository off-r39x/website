// Test double and rigs for API-ADM-CNT-001 / 002, the administration of the Event's public fields (PR-L2-5a, SPEC-110 §46,
// UCR-110-030, §41 API-ADM-READ-004). Test only: a recording Event store, a createApp rig over it and a createApp rig over the
// real repositories. Synthetic data only; nothing here is reachable from production code.
//
// The store contract below is declared by PR-L2-5a C1 from the plan's repository section (C3: `readForAdmin()` and
// `update(input)` of `createEventRepository`). The plan names the result words and the values; this file names the input fields
// the way the Role Assignment store does (`claim`, `actorProfileRef`, `audit`, `changes`, `expectedUpdatedAt`,
// `acceptsDetail`), and C3 / C4 follow these names. The ports are declared here, not imported, because the production types do
// not exist before C3 / C4. `changes` holds the body's edit fields under their wire names.

import { createApp } from "../../../apps/api/src/api/app.ts";
import type {
  PrincipalRecord,
  PrincipalStore,
  TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createCounterKeyFactory } from "../../../packages/security/src/index.ts";
import { createTestRateLimit, peer, TEST_HMAC_KEY } from "../rate-limit/api.ts";
import type { RecordingAuditWriteFailureMetrics } from "./audit-write-failure-metrics.ts";
import {
  createRecordingCapabilityDenialStore,
  type RecordingCapabilityDenialStore,
} from "./capability-denial-store.ts";
import {
  API,
  bearer,
  type OwnerOrderRig,
  ownerOrderRig,
  PROFILE_REF,
  ref,
  WEB,
} from "./owner-order-detail.ts";
import { type RolePrincipalKind, rolePrincipal } from "./role-assignment-rig.ts";

export { bearer, PROFILE_REF, type RolePrincipalKind, ref, rolePrincipal, WEB };

export const ADMIN_EVENT_PATH = "/api/v1/admin/event";
/** An Idempotency-Key of 16 to 128 printable ASCII characters (API-IDM-011). */
export const KEY = "synthetic-key-0000000001";
export const OTHER_KEY = "synthetic-key-0000000002";
export const EVENT_REF = "00000000-0000-4000-8000-0000000005e1";
export const EVENT_NAME_MARKER = "synthetic-event-marker-name";

/** The eight edit fields of API-ADM-CNT-002, in the order the Audit's `changed_fields` uses. */
export const EDIT_FIELDS = [
  "name",
  "summary",
  "starts_at",
  "ends_at",
  "venue_name",
  "venue_details",
  "access_information",
  "participant_notices",
] as const;
export type EditField = (typeof EDIT_FIELDS)[number];
export type EventChangesLike = Partial<Record<EditField, string | null>>;

/** The eleven wire items of API-ADM-CNT-001 (also what the repository returns). */
export interface AdminEventRowLike {
  event_ref: string;
  name: string;
  summary: string | null;
  starts_at: string | null;
  ends_at: string | null;
  venue_name: string | null;
  venue_details: string | null;
  access_information: string | null;
  participant_notices: string | null;
  business_timezone: string;
  updated_at: string;
}

export const adminEventRow = (overrides: Partial<AdminEventRowLike> = {}): AdminEventRowLike => ({
  event_ref: EVENT_REF,
  name: EVENT_NAME_MARKER,
  summary: "synthetic summary",
  starts_at: "2030-06-15T03:00:00.000Z",
  ends_at: "2030-06-15T09:30:00.000Z",
  venue_name: "synthetic hall",
  venue_details: null,
  access_information: "",
  participant_notices: "synthetic notice one\nsynthetic notice two",
  business_timezone: "Asia/Tokyo",
  updated_at: "2026-12-01T01:02:03.456Z",
  ...overrides,
});

export interface EventClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
export interface EventUpdateInputLike {
  claim: EventClaimLike;
  /** The Public Reference of the Administrator's Business Profile. */
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
  /** Only the edit fields the body holds (null, "" and absent are different). */
  changes: EventChangesLike;
  /** Present only when the body holds `expected_updated_at`. */
  expectedUpdatedAt?: string | undefined;
  /** UCR-110-031: does the detail satisfy the response schema? Asked before the commit. */
  acceptsDetail: (event: AdminEventRowLike) => boolean;
}
export type EventRefusalStatus =
  | "reused"
  | "conflict"
  | "period_violation"
  | "none"
  | "multiple"
  | "stored_value_invalid"
  | "unavailable"
  | "commit_unknown";
export type EventUpdateResultLike =
  | { status: "updated" | "unchanged" | "replay"; event: AdminEventRowLike }
  | { status: EventRefusalStatus }
  /** SPEC-160 §36.1 / §42: the Audit Event insert failed, so the update rolled back; `temporary` is a temporary database failure. */
  | { status: "audit_write_failed"; failure: "temporary" | "unexpected" };
export type AdminEventReadLike =
  | { kind: "found"; event: AdminEventRowLike }
  | { kind: "none" | "multiple" | "unavailable" };

export interface EventRepositoryLike {
  readForAdmin(): Promise<AdminEventReadLike>;
  update(input: EventUpdateInputLike): Promise<EventUpdateResultLike>;
}

export interface RecordingAdminEventStore extends EventRepositoryLike {
  readonly readCalls: number[];
  readonly updateCalls: EventUpdateInputLike[];
  /** What `readForAdmin` answers (default: `found` with `adminEventRow()`). */
  setRead(result: AdminEventReadLike | undefined): void;
  /** What `update` answers, or a function of the input (default: `updated` with the changes applied to `adminEventRow()`). */
  setUpdate(
    result:
      | EventUpdateResultLike
      | ((input: EventUpdateInputLike) => EventUpdateResultLike)
      | undefined,
  ): void;
}

function copyInput(input: EventUpdateInputLike): EventUpdateInputLike {
  return {
    claim: {
      ...input.claim,
      keyDigest: Buffer.from(input.claim.keyDigest),
      requestDigest: Buffer.from(input.claim.requestDigest),
    },
    actorProfileRef: input.actorProfileRef,
    audit: { ...input.audit },
    changes: structuredClone(input.changes),
    ...(Object.hasOwn(input, "expectedUpdatedAt")
      ? { expectedUpdatedAt: input.expectedUpdatedAt }
      : {}),
    acceptsDetail: input.acceptsDetail,
  };
}

export function createRecordingAdminEventStore(): RecordingAdminEventStore {
  const readCalls: number[] = [];
  const updateCalls: EventUpdateInputLike[] = [];
  let read: AdminEventReadLike | undefined;
  let update: Parameters<RecordingAdminEventStore["setUpdate"]>[0];
  return {
    readCalls,
    updateCalls,
    setRead(result) {
      read = result;
    },
    setUpdate(result) {
      update = result;
    },
    async readForAdmin() {
      readCalls.push(readCalls.length + 1);
      return structuredClone(read ?? { kind: "found", event: adminEventRow() });
    },
    async update(input) {
      updateCalls.push(copyInput(input));
      const planned = typeof update === "function" ? update(input) : update;
      return structuredClone(
        planned ?? { status: "updated", event: adminEventRow({ ...(input.changes as object) }) },
      );
    },
  };
}

/** The headers of a PATCH: Bearer token, Origin, JSON and the key; `undefined` values are left out. */
export const patchHeaders = (
  key: string | null = KEY,
  extra: Record<string, string | undefined> = {},
): Record<string, string> =>
  Object.fromEntries(
    Object.entries({
      ...bearer,
      Origin: WEB,
      "Content-Type": "application/json",
      "Idempotency-Key": key ?? undefined,
      ...extra,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export interface AdminEventRigOptions {
  readonly principal?: RolePrincipalKind;
  /** Pass no `events` dependency to createApp (fail closed: 503). */
  readonly omitStore?: boolean;
  readonly overrides?: Record<string, unknown>;
  /** The `auditWriteFailures` metric of createApp (SPEC-160 §42 `r39x_audit_write_failures_total`); absent => none is given. */
  readonly auditWriteFailures?: RecordingAuditWriteFailureMetrics;
}
export interface AdminEventRig extends OwnerOrderRig {
  readonly events: RecordingAdminEventStore;
  readonly denials: RecordingCapabilityDenialStore;
  getEvent(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** PATCH with a JSON body. */
  patchEvent(
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** PATCH with a raw string body. */
  patchRaw(
    body: string | Uint8Array<ArrayBuffer>,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** How many Stage 3 entries the fixed reference `event` of the class admin_mutation holds (API-RLC-007). */
  eventStage3Count(): number;
  /** All Stage 3 resource counters of the class admin_mutation that hold an entry. */
  stage3Keys(): string[];
}

export function adminEventRig(options: AdminEventRigOptions = {}): AdminEventRig {
  const events = createRecordingAdminEventStore();
  const denials = createRecordingCapabilityDenialStore();
  const base = ownerOrderRig({
    principal: () => rolePrincipal(options.principal ?? "admin"),
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
    dependencies: {
      capabilityDenials: denials,
      ...(options.omitStore ? {} : { events }),
      ...(options.auditWriteFailures === undefined
        ? {}
        : { auditWriteFailures: options.auditWriteFailures }),
    },
  });
  // The resource key input is `kind NUL canonical reference` (API-RLC-007: kind `event`, the fixed identifier `event`).
  const eventKey = createCounterKeyFactory(TEST_HMAC_KEY, 1).key(
    "admin_mutation.resource",
    "resource",
    "event\0event",
  );
  const patchRaw: AdminEventRig["patchRaw"] = (body, key = KEY, headers = {}) =>
    base.send(ADMIN_EVENT_PATH, { method: "PATCH", headers: patchHeaders(key, headers), body });
  return {
    ...base,
    events,
    denials,
    getEvent: (query = "", headers = bearer) =>
      base.send(`${ADMIN_EVENT_PATH}${query}`, { headers }),
    patchRaw,
    patchEvent: (body, key = KEY, headers = {}) => patchRaw(JSON.stringify(body), key, headers),
    eventStage3Count: () => base.trs.store.count(eventKey),
    stage3Keys: () =>
      base.trs.store
        .keys()
        .filter(
          (name) => name.includes("admin_mutation.resource") && base.trs.store.count(name) > 0,
        ),
  };
}

// ---- createApp on the real repositories (the DB tests) ----------------------------------------------------------------

export interface EventDbAppOptions {
  /** `createEventRepository(pool)`. */
  readonly events: unknown;
  /** `createCapabilityDenialRepository(pool)`. */
  readonly capabilityDenials: unknown;
  /** `createPublicContentRepository(pool)` for the public read of the same Event. */
  readonly publicContent?: unknown;
  readonly actor: { ref: string; authSubject: string };
  /** Default: ADMINISTRATOR. */
  readonly roles?: readonly string[];
  /** Default: true. */
  readonly emailVerified?: boolean;
}
export interface EventDbApp {
  readonly records: Record<string, unknown>[];
  get(headers?: Record<string, string>): Promise<Response>;
  publicEvent(): Promise<Response>;
  patch(
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
}

/** createApp on real repositories with its own in-memory rate limit, a stub verifier and a stub Principal source. */
export function eventDbApp(options: EventDbAppOptions): EventDbApp {
  const records: Record<string, unknown>[] = [];
  const trs = createTestRateLimit();
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const verifier: TokenVerifier = { verify: async () => ({ subject: options.actor.authSubject }) };
  const store: PrincipalStore = {
    findByAuthSubject: async (): Promise<PrincipalRecord> => ({
      directory: {
        authSubject: options.actor.authSubject,
        emailVerified: options.emailVerified ?? true,
      },
      profile: {
        id: "1",
        publicRef: options.actor.ref,
        authSubject: options.actor.authSubject,
      },
      roles: [...(options.roles ?? ["ADMINISTRATOR"])],
    }),
  };
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    rateLimit: trs.rateLimit,
    auth: { verifier, store },
    // Spread, so that this file compiles before AppDependencies carries `events` (PR-L2-5a C4).
    ...{
      events: options.events,
      capabilityDenials: options.capabilityDenials,
      ...(options.publicContent === undefined ? {} : { publicContent: options.publicContent }),
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const send = async (path: string, init?: RequestInit): Promise<Response> =>
    app.request(`${API}${path}`, init, peer());
  return {
    records,
    get: (headers = bearer) => send(ADMIN_EVENT_PATH, { headers }),
    publicEvent: () => send("/api/v1/public/event"),
    patch: (body, key = KEY, headers = {}) =>
      send(ADMIN_EVENT_PATH, {
        method: "PATCH",
        headers: patchHeaders(key, headers),
        body: JSON.stringify(body),
      }),
  };
}
