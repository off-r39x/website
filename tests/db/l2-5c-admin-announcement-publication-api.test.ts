// PR-L2-5c-3 C1a (TC-API-ADM-CNT-013-101 .. 108, TC-API-ADM-CNT-014-101 and TC-API-ADM-CNT-016-101, G3 / G4 on a real
// PostgreSQL 17): API-ADM-CNT-013 (publish), API-ADM-CNT-014 (archive) and API-ADM-CNT-016 (restore-draft), POST
// /api/v1/admin/announcements/{announcement_ref}/{command}, SPEC-030 §8.2, SPEC-110 §46, §46.1, §18.1, §41 API-ADM-READ-004,
// SPEC-100 DB-TIM-002 / 003 / 004, DB-STA-002, SPEC-160 §36.1, §37, §42: createApp with the Announcement administration
// repository on the app_api_runtime role (verified TLS), the in-memory rate limit and a stub Administrator Principal whose
// Business Profile is a real row, plus the repository itself where the outcome is not visible over HTTP. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the
// repository method and the routes exist, so each case fails until PR-L2-5c-3 C3 / C4.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import { adminAnnouncementDetailSchema } from "../../packages/api-contract/src/index.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import {
  type AnnouncementPublicationCommandLike,
  type AnnouncementPublicationInputLike,
  type AnnouncementPublicationResultLike,
  type AnnouncementRowLike,
  DETAIL_KEYS,
  detailData,
  expectedPublicationClaim,
  KEY,
  mutationHeaders,
  OTHER_KEY,
  publicationPath,
  ref,
  rolePrincipal,
} from "../harness/api/announcement-rig.ts";
import { createRecordingAuditWriteFailureMetrics } from "../harness/api/audit-write-failure-metrics.ts";
import { auditWriteFailures } from "../harness/api/role-assignment-rig.ts";
import {
  failingConnectPool,
  hangingConnectPool,
  installAnnouncementInsertDelay,
  installAnnouncementStatementFault,
  installAnnouncementUpdateStatementRefusal,
  rowOrIndexLockWaiters,
} from "../harness/db/announcement-faults.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  insertAnnouncement,
  insertEvent,
  resetPublicContent,
  type State,
} from "../harness/db/public-content-rows.ts";
import { installRoleClaimBarrier } from "../harness/db/role-assignment-faults.ts";
import { readUpdatedAtMicros, setUpdatedAtMicros } from "../harness/db/updated-at.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const ADMIN_PROFILE = ref(0xa01);
const ADMIN_SUBJECT = ref(0xab1);
const EVENT_REF = ref(0xe01);
const OTHER_EVENT_REF = ref(0xe02);
const TARGET = ref(0xc01);
const OTHER_TARGET = ref(0xc02);
const SEEDED_AT = "2026-11-10T00:00:00.456999Z";
const SEEDED_WIRE = "2026-11-10T00:00:00.456Z";
const WRONG = "2026-11-10T00:00:00.457Z";
const YEAR_ZERO = "0000-01-01T00:00:00.000Z";
/** published_at of a seeded PUBLISHED or ARCHIVED row, to the microsecond and on the wire. */
const PUBLISHED_AT = "2026-11-05T00:00:00.250999Z";
const PUBLISHED_WIRE = "2026-11-05T00:00:00.250Z";
const OLD_TITLE = "synthetic-old-title";
const OLD_BODY = "synthetic-old-body\nline two";

type Command = AnnouncementPublicationCommandLike;
type OperationId = "API-ADM-CNT-013" | "API-ADM-CNT-014" | "API-ADM-CNT-016";
/** Each command, its target and one state it moves a row from. */
const TRANSITIONS: {
  command: Command;
  operationId: OperationId;
  target: State;
  from: State;
}[] = [
  { command: "publish", operationId: "API-ADM-CNT-013", target: "PUBLISHED", from: "DRAFT" },
  { command: "archive", operationId: "API-ADM-CNT-014", target: "ARCHIVED", from: "PUBLISHED" },
  { command: "restore-draft", operationId: "API-ADM-CNT-016", target: "DRAFT", from: "ARCHIVED" },
];
const changedFieldsOf = (command: Command): string[] =>
  command === "publish" ? ["published_at", "state"] : ["state"];

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;
let runtimeUrl: URL;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath as string, "utf8");
  runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

async function resetWorld(): Promise<void> {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
}
beforeEach(async () => {
  await resetWorld();
  await admin.query("DELETE FROM app.business_profiles WHERE public_ref = $1::uuid", [
    ADMIN_PROFILE,
  ]);
  await admin.query(
    "INSERT INTO app.business_profiles(public_ref, auth_subject) VALUES ($1::uuid, $2::uuid)",
    [ADMIN_PROFILE, ADMIN_SUBJECT],
  );
});

type Repository = {
  changeAnnouncementPublication(
    input: AnnouncementPublicationInputLike,
  ): Promise<AnnouncementPublicationResultLike>;
};

/** createAnnouncementAdminRepository(pool), with the method of PR-L2-5c-3 C3 checked by name. */
function repositoryOn(pool: Pool): Repository {
  const repository = dbPackage.createAnnouncementAdminRepository(pool) as unknown as Repository;
  if (typeof repository.changeAnnouncementPublication !== "function")
    throw new Error("the Announcement repository has no changeAnnouncementPublication yet");
  return repository;
}
const repository = () => repositoryOn(runtime.pool);

const ACCEPT = () => true;
/** The check the service hands the repository: the response schema of API-ADM-CNT-010 over the wire form of the detail. */
const SCHEMA_ACCEPTS = (detail: AnnouncementRowLike): boolean =>
  adminAnnouncementDetailSchema.safeParse(detailData(detail)).success;

const publicationInput = (
  command: Command,
  options: {
    key?: string;
    expected?: string;
    announcementRef?: string;
    acceptsDetail?: AnnouncementPublicationInputLike["acceptsDetail"];
  } = {},
): AnnouncementPublicationInputLike => {
  const { key = KEY, expected = SEEDED_WIRE, announcementRef = TARGET } = options;
  return {
    claim: expectedPublicationClaim(
      command,
      announcementRef,
      { expected_updated_at: expected },
      key,
      ADMIN_PROFILE,
    ),
    actorProfileRef: ADMIN_PROFILE,
    announcementRef,
    command,
    expectedUpdatedAt: expected,
    audit: { requestId: randomUUID(), operationExecutionId: randomUUID() },
    acceptsDetail: options.acceptsDetail ?? ACCEPT,
  };
};

/** A fresh app (and so a fresh rate limit) on `pool`, with a recording logger and Audit failure metric. */
function appFor(pool: Pool = runtime.pool) {
  const principal = rolePrincipal("admin");
  // The Principal of the seeded Business Profile row: the idempotency record refers to it.
  const actor: typeof principal = {
    directory: { authSubject: ADMIN_SUBJECT, emailVerified: true },
    profile: { id: "1", publicRef: ADMIN_PROFILE, authSubject: ADMIN_SUBJECT },
    roles: principal.roles,
  };
  const records: Record<string, unknown>[] = [];
  const metrics = createRecordingAuditWriteFailureMetrics();
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    logger: createLogger(
      { service: "API", environment: "test", actor_type: "ADMINISTRATOR" },
      (line: string) => {
        records.push(JSON.parse(line) as Record<string, unknown>);
      },
    ),
    auth: {
      verifier: { verify: async () => ({ subject: ADMIN_SUBJECT }) },
      store: { findByAuthSubject: async () => actor },
    },
    ...{
      announcementAdmin: dbPackage.createAnnouncementAdminRepository(pool),
      capabilityDenials: dbPackage.createCapabilityDenialRepository(runtime.pool),
      auditWriteFailures: metrics,
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const run = async (
    command: Command,
    expected: string = SEEDED_WIRE,
    key: string = KEY,
    announcementRef: string = TARGET,
  ): Promise<Response> =>
    app.request(
      `${API}${publicationPath(command, announcementRef)}`,
      {
        method: "POST",
        headers: mutationHeaders(key),
        body: JSON.stringify({ expected_updated_at: expected }),
      },
      peer(),
    );
  return { records, metrics, run };
}

type Envelope = {
  data?: Record<string, unknown>;
  error?: { code: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
const dataOf = async (res: Response, status = 200): Promise<Record<string, unknown>> => {
  const body = await bodyOf(res);
  expect(res.status, JSON.stringify(body.error)).toBe(status);
  return body.data as Record<string, unknown>;
};
const expectError = async (res: Response, status: number, code: string, label: string) => {
  const body = await bodyOf(res);
  expect(res.status, label).toBe(status);
  expect(body.error, label).toMatchObject({ code, details: null });
  expect(body, label).not.toHaveProperty("data");
};

interface StoredAnnouncement {
  public_ref: string;
  event_id: string;
  title: string;
  body: string;
  state: State;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}
const announcements = async (): Promise<StoredAnnouncement[]> =>
  (
    await admin.query(
      `SELECT public_ref::text AS public_ref, event_id::text AS event_id, title, body, state,
              published_at::text AS published_at, created_at::text AS created_at, updated_at::text AS updated_at
         FROM app.announcements ORDER BY id`,
    )
  ).rows as StoredAnnouncement[];
const audits = async () =>
  (await admin.query("SELECT to_jsonb(a) AS j FROM app.audit_events a ORDER BY a.id")).rows.map(
    (row) => row.j as Record<string, unknown>,
  );
const records = async () =>
  (
    await admin.query(
      "SELECT operation_id, result_refs::text[] AS refs, result_ref_type FROM app.idempotency_records ORDER BY id",
    )
  ).rows as { operation_id: string; refs: string[]; result_ref_type: string | null }[];
/** Every row a command may write. */
const world = async () => ({
  rows: await announcements(),
  audits: await audits(),
  records: await records(),
});

async function oneEvent(): Promise<string> {
  return insertEvent(admin, { ref: EVENT_REF });
}
async function seedTarget(
  seed: {
    state?: State;
    publishedAt?: string | null;
    updatedAt?: string;
    announcementRef?: string;
    eventId?: string;
  } = {},
): Promise<string> {
  const state = seed.state ?? "DRAFT";
  const eventId = seed.eventId ?? (await oneEvent());
  const announcementRef = seed.announcementRef ?? TARGET;
  await insertAnnouncement(admin, eventId, {
    ref: announcementRef,
    state,
    publishedAt:
      seed.publishedAt === undefined ? (state === "DRAFT" ? null : PUBLISHED_AT) : seed.publishedAt,
    title: OLD_TITLE,
    body: OLD_BODY,
  });
  await setUpdatedAtMicros(
    admin,
    "app.announcements",
    announcementRef,
    seed.updatedAt ?? SEEDED_AT,
  );
  return eventId;
}
const updatedAtMicros = () => readUpdatedAtMicros(admin, "app.announcements", TARGET);

/** A comparison of the stored published_at with an instant, judged by PostgreSQL (to the microsecond). */
const publishedAtIs = async (operator: "=" | ">", instant: string): Promise<boolean> =>
  (
    await admin.query(
      `SELECT published_at ${operator} $2::timestamptz AS ok FROM app.announcements WHERE public_ref = $1::uuid`,
      [TARGET, instant],
    )
  ).rows[0].ok as boolean;

const commandAudit = (
  operationId: OperationId,
  before: State,
  after: State,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  audit_event_type: "PRIVILEGED_OPERATION",
  actor_type: "ADMINISTRATOR",
  actor_ref: ADMIN_PROFILE,
  effective_role: "ADMINISTRATOR",
  capability: "public_content.manage",
  operation_id: operationId,
  target_type: "PUBLIC_CONTENT",
  target_ref: TARGET,
  precondition_result: "PASSED",
  audit_result: "COMMITTED",
  before_state: before,
  after_state: after,
  safe_change_summary: {},
  ...overrides,
});
/** The changed field names, in any order. */
const changedFields = (audit: Record<string, unknown> | undefined): string[] =>
  [...((audit?.changed_fields as string[] | undefined) ?? [])].sort();
const noValueIn = (value: unknown, markers: string[], label = "") => {
  const text = JSON.stringify(value);
  for (const marker of markers) expect(text, `${label} ${marker}`).not.toContain(marker);
};
const SECRETS = [OLD_TITLE, "synthetic-old-body", KEY, SEEDED_WIRE];

/** One record and one Audit Event of the command, and nothing else. */
async function expectOneMutation(
  operationId: OperationId,
  before: State,
  after: State,
  auditResult: "COMMITTED" | "NOOP",
  fields: string[],
): Promise<void> {
  expect(await records()).toEqual([
    { operation_id: operationId, refs: [TARGET], result_ref_type: "ANNOUNCEMENT" },
  ]);
  const events = await audits();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject(
    commandAudit(operationId, before, after, { audit_result: auditResult }),
  );
  expect(changedFields(events[0])).toEqual(fields);
  noValueIn(events, SECRETS, "audit");
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${label}`);
}

/**
 * Holds the row lock of TARGET on a second administrator connection (its own, so that `admin` reads pg_stat_activity outside a
 * transaction) until `waiters` backends wait on it, then releases it.
 */
async function behindRowLock(
  waiters: number,
  start: () => Promise<Response>[],
): Promise<Response[]> {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  let settled: Promise<Response[]>;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.announcements WHERE public_ref = $1::uuid FOR UPDATE", [
      TARGET,
    ]);
    settled = Promise.all(start());
    await waitFor(
      async () => (await rowOrIndexLockWaiters(admin)) >= waiters,
      "both requests wait for the row",
    );
    await holder.query("COMMIT");
  } finally {
    await holder.end();
  }
  return settled;
}

describe("TC-API-ADM-CNT-013-101 publish moves a DRAFT to PUBLISHED with the transaction time, is a NOOP on a PUBLISHED row and is refused on an ARCHIVED row, a mismatch or an unknown reference (API-ADM-CNT-013, SPEC-030 §8.2, SPEC-110 §46.1 の4・5・6・10, OBS-AUD-006, SPEC-160 §37)", () => {
  it("TC-API-ADM-CNT-013-101 (a) a never published DRAFT is 200 PUBLISHED: published_at is the transaction time, updated_at advances, one record and one COMMITTED Audit Event of state and published_at", async () => {
    await seedTarget();
    const app = appFor();
    const data = await dataOf(await app.run("publish"));
    expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
    expect(data).toMatchObject({
      announcement_ref: TARGET,
      title: OLD_TITLE,
      body: OLD_BODY,
      state: "PUBLISHED",
    });
    expect(data.published_at).not.toBeNull();
    expect((data.updated_at as string) > SEEDED_WIRE).toBe(true);
    expect((await announcements())[0]).toMatchObject({ state: "PUBLISHED" });
    await expectOneMutation("API-ADM-CNT-013", "DRAFT", "PUBLISHED", "COMMITTED", [
      "published_at",
      "state",
    ]);
    // DB-TIM-002: published_at and the Audit Event carry the one transaction time.
    expect(
      (
        await admin.query(
          `SELECT a.occurred_at = n.published_at AS same FROM app.audit_events a
             JOIN app.announcements n ON n.public_ref::text = a.target_ref`,
        )
      ).rows[0].same,
    ).toBe(true);
    noValueIn(app.records, SECRETS, "log");
    expect(auditWriteFailures(app.records)).toEqual([]);
  });

  it.each([
    ["a stale expected_updated_at", "2020-01-01T00:00:00.000Z"],
    ["year 0000", YEAR_ZERO],
  ])(
    "TC-API-ADM-CNT-013-101 (b) a PUBLISHED row with %s is 200 NOOP: the row is unchanged to the microsecond, one record and one NOOP Audit Event with no changed field",
    async (_label, expected) => {
      await seedTarget({ state: "PUBLISHED" });
      const before = await announcements();
      const data = await dataOf(await appFor().run("publish", expected));
      expect(data).toMatchObject({
        state: "PUBLISHED",
        published_at: PUBLISHED_WIRE,
        updated_at: SEEDED_WIRE,
      });
      expect(await announcements()).toEqual(before);
      expect(await updatedAtMicros()).toBe(SEEDED_AT);
      await expectOneMutation("API-ADM-CNT-013", "PUBLISHED", "PUBLISHED", "NOOP", []);
    },
  );

  it.each([
    ["(c) an ARCHIVED row with a matching expected_updated_at", "ARCHIVED", SEEDED_WIRE],
    ["(c) an ARCHIVED row with a mismatch", "ARCHIVED", WRONG],
    ["(d) a DRAFT with a mismatch", "DRAFT", WRONG],
    ["(d) a DRAFT with year 0000", "DRAFT", YEAR_ZERO],
  ] as const)(
    "TC-API-ADM-CNT-013-101 %s is 409 STATE_CONFLICT and changes nothing: no record, no Audit Event",
    async (label, state, expected) => {
      await seedTarget({ state });
      const before = await world();
      expect(
        await repository().changeAnnouncementPublication(publicationInput("publish", { expected })),
      ).toEqual({ status: "state_conflict" });
      await expectError(await appFor().run("publish", expected), 409, "STATE_CONFLICT", label);
      expect(await world()).toEqual(before);
    },
  );

  // publish on ARCHIVED is the only refusal by state: archive and restore-draft have none (the third state is their NOOP).
  // The UPDATE's own `state = ANY(...)` would give the same 409, so only the absence of the statement shows the judgement.
  it("TC-API-ADM-CNT-013-101 (c) the 409 of an ARCHIVED row is judged under the lock, before any UPDATE of app.announcements is run", async () => {
    await seedTarget({ state: "ARCHIVED" });
    const before = await world();
    const refusal = await installAnnouncementUpdateStatementRefusal(admin);
    try {
      // The trigger is live, a statement that matches no row included.
      await expect(
        admin.query("UPDATE app.announcements SET title = title WHERE false"),
      ).rejects.toMatchObject({ code: "P0001" });
      expect(await repository().changeAnnouncementPublication(publicationInput("publish"))).toEqual(
        { status: "state_conflict" },
      );
      await expectError(await appFor().run("publish"), 409, "STATE_CONFLICT", "no UPDATE");
    } finally {
      await refusal.remove();
    }
    expect(await world()).toEqual(before);
  });

  it("TC-API-ADM-CNT-013-101 (e) an unknown reference is 404 and writes nothing", async () => {
    await seedTarget();
    const before = await world();
    const unknown = ref(0xcff);
    expect(
      await repository().changeAnnouncementPublication(
        publicationInput("publish", { announcementRef: unknown }),
      ),
    ).toEqual({ status: "not_found" });
    await expectError(
      await appFor().run("publish", SEEDED_WIRE, KEY, unknown),
      404,
      "RESOURCE_NOT_FOUND",
      "unknown",
    );
    expect(await world()).toEqual(before);
  });

  it("TC-API-ADM-CNT-013-101 (f) publishing again after restore-draft sets a newer published_at", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const app = appFor();
    const restored = await dataOf(await app.run("restore-draft"));
    expect(restored).toMatchObject({ state: "DRAFT", published_at: PUBLISHED_WIRE });
    const published = await dataOf(
      await app.run("publish", restored.updated_at as string, OTHER_KEY),
    );
    expect(published.state).toBe("PUBLISHED");
    expect(await publishedAtIs(">", PUBLISHED_AT)).toBe(true);
    expect((published.published_at as string) > PUBLISHED_WIRE).toBe(true);
  });
});

/** The cases that archive and restore-draft share: a transition that keeps published_at, the NOOP and the mismatch. */
async function expectKeepingTransition(
  command: "archive" | "restore-draft",
  from: State,
  publishedAt: string | null,
): Promise<void> {
  const { operationId, target } = TRANSITIONS.find(
    (candidate) => candidate.command === command,
  ) as (typeof TRANSITIONS)[number];
  await seedTarget({ state: from, publishedAt });
  const before = (await announcements())[0];
  const data = await dataOf(await appFor().run(command));
  expect(data.state).toBe(target);
  expect(data.published_at).toBe(publishedAt === null ? null : PUBLISHED_WIRE);
  expect((data.updated_at as string) > SEEDED_WIRE).toBe(true);
  expect((await announcements())[0]).toMatchObject({
    state: target,
    published_at: before?.published_at,
  });
  await expectOneMutation(operationId, from, target, "COMMITTED", ["state"]);
}
async function expectNoop(command: "archive" | "restore-draft", state: State): Promise<void> {
  const { operationId } = TRANSITIONS.find(
    (candidate) => candidate.command === command,
  ) as (typeof TRANSITIONS)[number];
  await seedTarget({ state });
  const before = await announcements();
  expect(await dataOf(await appFor().run(command, "2020-01-01T00:00:00.000Z"))).toMatchObject({
    state,
    updated_at: SEEDED_WIRE,
  });
  expect(await announcements()).toEqual(before);
  expect(await updatedAtMicros()).toBe(SEEDED_AT);
  await expectOneMutation(operationId, state, state, "NOOP", []);
  expect(
    await repository().changeAnnouncementPublication(
      publicationInput(command, { key: OTHER_KEY, expected: YEAR_ZERO }),
    ),
  ).toMatchObject({ status: "unchanged", announcement: { state } });
}
async function expectMismatch(command: Command, state: State): Promise<void> {
  await seedTarget({ state });
  const before = await world();
  await expectError(await appFor().run(command, WRONG), 409, "STATE_CONFLICT", `${state}`);
  expect(await world()).toEqual(before);
}

describe("TC-API-ADM-CNT-014-101 archive moves a DRAFT or a PUBLISHED row to ARCHIVED and keeps published_at, is a NOOP on an ARCHIVED row and refuses a mismatch (API-ADM-CNT-014, SPEC-030 §8.2, SPEC-110 §46.1 の4・5・6・10, OBS-AUD-006)", () => {
  it.each([
    ["DRAFT", null],
    ["PUBLISHED", PUBLISHED_AT],
  ] as const)(
    "TC-API-ADM-CNT-014-101 from %s: 200 ARCHIVED, published_at unchanged, one COMMITTED Audit Event of state",
    async (from, publishedAt) => {
      await expectKeepingTransition("archive", from, publishedAt);
    },
  );

  it("TC-API-ADM-CNT-014-101 an ARCHIVED row with a stale expected_updated_at is 200 NOOP with one NOOP Audit Event and one record", async () => {
    await expectNoop("archive", "ARCHIVED");
  });

  it.each(["DRAFT", "PUBLISHED"] as const)(
    "TC-API-ADM-CNT-014-101 a %s row with a mismatch is 409 and nothing is added",
    async (state) => {
      await expectMismatch("archive", state);
    },
  );
});

describe("TC-API-ADM-CNT-016-101 restore-draft moves a PUBLISHED or ARCHIVED row to DRAFT and keeps published_at, is a NOOP on a DRAFT and refuses a mismatch (API-ADM-CNT-016, SPEC-030 §8.2, SPEC-110 §46.1 の4・5・6・10, OBS-AUD-006)", () => {
  it.each(["PUBLISHED", "ARCHIVED"] as const)(
    "TC-API-ADM-CNT-016-101 from %s: 200 DRAFT, published_at unchanged, one COMMITTED Audit Event of state",
    async (from) => {
      await expectKeepingTransition("restore-draft", from, PUBLISHED_AT);
    },
  );

  it("TC-API-ADM-CNT-016-101 a DRAFT with a stale expected_updated_at is 200 NOOP", async () => {
    await expectNoop("restore-draft", "DRAFT");
  });

  it.each(["PUBLISHED", "ARCHIVED"] as const)(
    "TC-API-ADM-CNT-016-101 a %s row with a mismatch is 409 and nothing is added",
    async (state) => {
      await expectMismatch("restore-draft", state);
    },
  );

  it("TC-API-ADM-CNT-016-101 ARCHIVED reaches PUBLISHED only through restore-draft and then publish", async () => {
    await seedTarget({ state: "ARCHIVED" });
    const app = appFor();
    await expectError(await app.run("publish"), 409, "STATE_CONFLICT", "direct");
    const restored = await dataOf(await app.run("restore-draft"));
    expect(
      await dataOf(await app.run("publish", restored.updated_at as string, OTHER_KEY)),
    ).toMatchObject({ state: "PUBLISHED" });
    expect((await audits()).map((event) => [event.before_state, event.after_state])).toEqual([
      ["ARCHIVED", "DRAFT"],
      ["DRAFT", "PUBLISHED"],
    ]);
  });
});

/** A command whose Audit Event fails: the row it starts from and what the first committed request leaves. */
interface Subject {
  readonly label: string;
  readonly command: Command;
  readonly operationId: OperationId;
  readonly from: State;
  readonly after: State;
  readonly auditResult: "COMMITTED" | "NOOP";
}
const SUBJECTS: Subject[] = [
  ...TRANSITIONS.map(
    ({ command, operationId, from, target }): Subject => ({
      label: command,
      command,
      operationId,
      from,
      after: target,
      auditResult: "COMMITTED",
    }),
  ),
  {
    label: "NOOP publish",
    command: "publish",
    operationId: "API-ADM-CNT-013",
    from: "PUBLISHED",
    after: "PUBLISHED",
    auditResult: "NOOP",
  },
];
const FAILING: [string, "temporary" | "unexpected", () => Promise<() => Promise<void>>][] = [
  [
    "FP.AUDIT.INSERT_FAILURE 57014",
    "temporary",
    async () => {
      const fault = await installAnnouncementStatementFault(
        admin,
        "app.audit_events",
        "BEFORE INSERT",
        "57014",
        "always",
      );
      return () => fault.remove();
    },
  ],
  [
    "INSERT revoked",
    "unexpected",
    async () => {
      await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
      return async () => {
        await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
      };
    },
  ],
];

describe("TC-API-ADM-CNT-013-102 a command whose Audit Event cannot be written leaves nothing and reports audit_write_failed, and a lost COMMIT answer is commit_unknown (OBS-AUD-007, API-IDM-004, SPEC-160 §36.1, §42, OBS-ALT-035, SPEC-110 §46.1 の10, FP.AUDIT.INSERT_FAILURE, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  for (const subject of SUBJECTS)
    it.each(FAILING)(
      `TC-API-ADM-CNT-013-102 (a)(b) ${subject.label} %s: the repository reports audit_write_failed (%s), nothing is written, the app answers with one log and one metric and the same key is then a first request`,
      async (_name, failure, arm) => {
        await seedTarget({ state: subject.from });
        const before = await world();
        let restore = await arm();
        try {
          expect(
            await repository().changeAnnouncementPublication(publicationInput(subject.command)),
          ).toEqual({ status: "audit_write_failed", failure });
        } finally {
          await restore();
        }
        expect(await world()).toEqual(before);
        restore = await arm();
        const app = appFor();
        try {
          const [status, code] =
            failure === "temporary"
              ? ([503, "DATABASE_TEMPORARY_FAILURE"] as const)
              : ([500, "INTERNAL_ERROR"] as const);
          await expectError(await app.run(subject.command), status, code, failure);
        } finally {
          await restore();
        }
        expect(await world()).toEqual(before);
        const logs = auditWriteFailures(app.records);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ level: "ERROR", operation_id: subject.operationId });
        if (failure === "temporary") expect(logs[0]?.failure_class).toBe("TEMPORARY_FAILURE");
        else {
          expect(logs[0]).toHaveProperty("failure_class", null);
          expect(logs[0]?.error_code).toBe("UNEXPECTED_INTERNAL_ERROR");
        }
        expect(app.metrics.calls).toEqual([
          {
            operation: subject.operationId,
            reason: failure === "temporary" ? "temporary_failure" : "unexpected_error",
          },
        ]);
        noValueIn(app.records, SECRETS, "log");
        expect((await appFor().run(subject.command)).status).toBe(200);
        await expectOneMutation(
          subject.operationId,
          subject.from,
          subject.after,
          subject.auditResult,
          subject.auditResult === "NOOP" ? [] : changedFieldsOf(subject.command),
        );
        if (subject.auditResult === "NOOP") {
          expect(await announcements()).toEqual(before.rows);
          expect(await updatedAtMicros()).toBe(SEEDED_AT);
        } else expect((await announcements())[0]?.state).toBe(subject.after);
      },
    );

  const publish = () => repository().changeAnnouncementPublication(publicationInput("publish"));
  const fault40001 = () =>
    installAnnouncementStatementFault(admin, "app.audit_events", "BEFORE INSERT", "40001", "once");

  it("TC-API-ADM-CNT-013-102 (c) 40001 once that succeeds on the retry is a 200 with one Audit Event, not an Audit persistence failure", async () => {
    await seedTarget();
    const fault = await fault40001();
    const app = appFor();
    try {
      expect((await app.run("publish")).status).toBe(200);
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await audits()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(app.metrics.calls).toEqual([]);
  });

  it("TC-API-ADM-CNT-013-102 (c) when the retry after a failed Audit insert cannot connect, the result is unavailable, not audit_write_failed", async () => {
    await seedTarget();
    const before = await world();
    const flaky = failingConnectPool(runtime.pool, 2);
    const fault = await fault40001();
    try {
      expect(
        await repositoryOn(flaky.pool).changeAnnouncementPublication(publicationInput("publish")),
      ).toEqual({ status: "unavailable" });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(flaky.connects()).toBe(2);
    expect(await world()).toEqual(before);
  });

  it("TC-API-ADM-CNT-013-102 (c) the transaction deadline reached while the Audit insert runs is audit_write_failed (temporary), and nothing is written", async () => {
    await seedTarget();
    const before = await world();
    // The claim takes 4.5 s and the Audit insert another 4.5 s: the 8 s deadline falls inside the insert.
    const delays: { remove(): Promise<void> }[] = [];
    try {
      delays.push(await installAnnouncementInsertDelay(admin, "app.idempotency_records", 4.5));
      delays.push(await installAnnouncementInsertDelay(admin, "app.audit_events", 4.5));
      expect(await publish()).toEqual({ status: "audit_write_failed", failure: "temporary" });
    } finally {
      for (const delay of delays.reverse()) await delay.remove();
    }
    expect(await world()).toEqual(before);
  }, 30_000);

  it.each([
    ["after the Audit insert succeeded (in the record's UPDATE)", "app.idempotency_records"],
    ["before the Audit insert starts (in the Announcement UPDATE)", "app.announcements"],
  ] as const)(
    "TC-API-ADM-CNT-013-102 (c) the transaction deadline reached %s is unavailable, not audit_write_failed",
    async (_label, table) => {
      await seedTarget();
      const before = await world();
      const delays: { remove(): Promise<void> }[] = [];
      try {
        delays.push(await installAnnouncementInsertDelay(admin, "app.idempotency_records", 4.5));
        delays.push(await installAnnouncementInsertDelay(admin, table, 4.5, "BEFORE UPDATE"));
        expect(await publish()).toEqual({ status: "unavailable" });
      } finally {
        for (const delay of delays.reverse()) await delay.remove();
      }
      expect(await world()).toEqual(before);
    },
    30_000,
  );

  it("TC-API-ADM-CNT-013-102 (c) when the Audit insert fails with 40001 and the retry reaches the deadline waiting for a connection, the result is unavailable", async () => {
    await seedTarget();
    const before = await world();
    const hanging = hangingConnectPool(runtime.pool, 2);
    const fault = await fault40001();
    try {
      expect(
        await repositoryOn(hanging.pool).changeAnnouncementPublication(publicationInput("publish")),
      ).toEqual({ status: "unavailable" });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(hanging.connects()).toBe(2);
    expect(await world()).toEqual(before);
  }, 30_000);

  it("TC-API-ADM-CNT-013-102 (c) a write after the Audit Event that fails (P0001 on the record's UPDATE) throws, writes nothing and logs no Audit failure", async () => {
    await seedTarget();
    const before = await world();
    const fault = await installAnnouncementStatementFault(
      admin,
      "app.idempotency_records",
      "BEFORE UPDATE",
      "P0001",
      "always",
    );
    const app = appFor();
    try {
      await expect(publish()).rejects.toMatchObject({ code: "P0001" });
      await expectError(await app.run("publish"), 500, "INTERNAL_ERROR", "P0001");
    } finally {
      await fault.remove();
    }
    expect(await world()).toEqual(before);
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(app.metrics.calls).toEqual([]);
  });

  it.each([
    ["repository", false],
    ["app", true],
  ] as const)(
    "TC-API-ADM-CNT-013-102 (d) %s: FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK is commit_unknown / 503 with no Audit failure log, and the same key replays the transitioned detail",
    async (_label, viaHttp) => {
      await seedTarget();
      const proxy = await startCommitAcknowledgementDropProxy(new URL(runtimeUrl.href), {
        mode: "drop_ack",
      });
      const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
      lossy.on("error", () => undefined);
      const app = appFor(lossy);
      try {
        if (viaHttp)
          await expectError(
            await app.run("publish"),
            503,
            "DATABASE_TEMPORARY_FAILURE",
            "drop_ack",
          );
        else
          expect(
            await repositoryOn(lossy).changeAnnouncementPublication(publicationInput("publish")),
          ).toEqual({ status: "commit_unknown" });
        expect(proxy.didDrop()).toBe(true);
      } finally {
        await lossy.end();
        await proxy.close();
      }
      expect(auditWriteFailures(app.records)).toEqual([]);
      expect(app.metrics.calls).toEqual([]);
      const committed = await world();
      expect(committed.audits).toHaveLength(1);
      expect(committed.records).toHaveLength(1);
      expect(committed.rows[0]?.state).toBe("PUBLISHED");
      expect(await dataOf(await appFor().run("publish"))).toMatchObject({ state: "PUBLISHED" });
      expect(await world()).toEqual(committed);
    },
  );
});

describe("TC-API-ADM-CNT-013-103 the same key replays the current detail and writes nothing, another request under it is refused (API-IDM-006, API-IDM-007, API-IDM-009, SPEC-110 §46.1 の4)", () => {
  it("TC-API-ADM-CNT-013-103 (a)(b) a resend is 200 with the current detail and adds nothing, also after another command archived the row (not 409)", async () => {
    await seedTarget();
    const app = appFor();
    const first = await dataOf(await app.run("publish"));
    let before = await world();
    expect(await dataOf(await app.run("publish"))).toEqual(first);
    expect(await world()).toEqual(before);
    await dataOf(await app.run("archive", first.updated_at as string, OTHER_KEY));
    before = await world();
    expect(await dataOf(await app.run("publish"))).toMatchObject({ state: "ARCHIVED" });
    expect(
      await repository().changeAnnouncementPublication(publicationInput("publish")),
    ).toMatchObject({ status: "replay", announcement: { state: "ARCHIVED" } });
    expect(await world()).toEqual(before);
  });

  it("TC-API-ADM-CNT-013-103 (c) the same key with another expected_updated_at or another reference is 409 IDEMPOTENCY_KEY_REUSED and changes nothing", async () => {
    const eventId = await seedTarget();
    await seedTarget({ announcementRef: OTHER_TARGET, eventId });
    const app = appFor();
    await dataOf(await app.run("publish"));
    const before = await world();
    await expectError(await app.run("publish", WRONG), 409, "IDEMPOTENCY_KEY_REUSED", "expected");
    await expectError(
      await app.run("publish", SEEDED_WIRE, KEY, OTHER_TARGET),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "reference",
    );
    expect(
      await repository().changeAnnouncementPublication(
        publicationInput("publish", { expected: WRONG }),
      ),
    ).toEqual({ status: "reused" });
    expect(await world()).toEqual(before);
  });

  it("TC-API-ADM-CNT-013-103 (d) two concurrent requests with the same key are two 200s with one transition, one record and one Audit Event", async () => {
    await seedTarget();
    const barrier = await installRoleClaimBarrier(admin, "API-ADM-CNT-013");
    let settled: Response[];
    try {
      await barrier.hold();
      const app = appFor();
      const first = app.run("publish");
      await waitFor(async () => (await barrier.reached()) >= 1, "the first claim");
      const second = app.run("publish");
      await waitFor(
        async () => (await rowOrIndexLockWaiters(admin)) >= 1,
        "the second claim waits",
      );
      await barrier.release();
      settled = await Promise.all([first, second]);
    } finally {
      await barrier.remove();
    }
    expect(settled.map((res) => res.status)).toEqual([200, 200]);
    await expectOneMutation("API-ADM-CNT-013", "DRAFT", "PUBLISHED", "COMMITTED", [
      "published_at",
      "state",
    ]);
  });
});

describe("TC-API-ADM-CNT-013-104 concurrent commands are serialized on the row (DB-STA-002, SPEC-110 §46.1 の4・5, API-IDM-009)", () => {
  it("TC-API-ADM-CNT-013-104 (a) two publishes with different keys are two 200s: published_at is set once, two records, one COMMITTED and one NOOP Audit Event", async () => {
    await seedTarget();
    const app = appFor();
    const settled = await behindRowLock(2, () => [
      app.run("publish", SEEDED_WIRE, KEY),
      app.run("publish", SEEDED_WIRE, OTHER_KEY),
    ]);
    const details = await Promise.all(settled.map((res) => dataOf(res)));
    expect(details.map((detail) => detail.state)).toEqual(["PUBLISHED", "PUBLISHED"]);
    expect(details[0]).toEqual(details[1]);
    expect(await records()).toHaveLength(2);
    const events = await audits();
    expect(events.map((event) => event.audit_result).sort()).toEqual(["COMMITTED", "NOOP"]);
  });

  it("TC-API-ADM-CNT-013-104 (b) a publish and an archive with the same precondition on a DRAFT are one 200 and one 409: the row holds the winner, one COMMITTED Audit Event and one record", async () => {
    await seedTarget();
    const app = appFor();
    const settled = await behindRowLock(2, () => [
      app.run("publish", SEEDED_WIRE, KEY),
      app.run("archive", SEEDED_WIRE, OTHER_KEY),
    ]);
    expect(settled.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = settled[0]?.status === 200 ? "PUBLISHED" : "ARCHIVED";
    expect((await announcements())[0]?.state).toBe(winner);
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ audit_result: "COMMITTED", after_state: winner });
    expect(await records()).toHaveLength(1);
  });
});

describe("TC-API-ADM-CNT-013-105 the public reads show an Announcement only while it is PUBLISHED, with the published_at of the command (BR-EVT-002, ADM-CNT-002, BR-EVT-003, SPEC-110 §46.1 の6)", () => {
  it("TC-API-ADM-CNT-013-105 DRAFT is hidden, publish shows it, archive and restore-draft hide it, a new publish shows the new published_at; no other table changes", async () => {
    await seedTarget();
    const reads = dbPackage.createPublicContentRepository(runtime.pool);
    const events = async () =>
      (await admin.query("SELECT to_jsonb(e) AS j FROM app.events e ORDER BY e.id")).rows;
    const eventsBefore = await events();
    const hidden = async (label: string) => {
      expect(await reads.listPublishedAnnouncements(), label).toEqual({ status: "ok", items: [] });
      expect(await reads.readPublishedAnnouncement(TARGET), label).toEqual({
        status: "not_found",
      });
    };
    const shown = async (publishedAt: unknown, label: string) => {
      const announcement = {
        publicRef: TARGET,
        title: OLD_TITLE,
        body: OLD_BODY,
        publishedAt,
      };
      expect(await reads.listPublishedAnnouncements(), label).toEqual({
        status: "ok",
        items: [announcement],
      });
      expect(await reads.readPublishedAnnouncement(TARGET), label).toEqual({
        status: "found",
        announcement,
      });
    };
    const app = appFor();
    await hidden("draft");
    const first = await dataOf(await app.run("publish", SEEDED_WIRE, `${KEY}-1`));
    await shown(first.published_at, "published");
    const archived = await dataOf(await app.run("archive", first.updated_at as string, `${KEY}-2`));
    await hidden("archived");
    const restored = await dataOf(
      await app.run("restore-draft", archived.updated_at as string, `${KEY}-3`),
    );
    await hidden("restored");
    const again = await dataOf(await app.run("publish", restored.updated_at as string, `${KEY}-4`));
    expect((again.published_at as string) > (first.published_at as string)).toBe(true);
    await shown(again.published_at, "published again");
    expect(await events()).toEqual(eventsBefore);
  });
});

/** Rows every database constraint accepts and the response schema refuses (fixed SQL). */
const OUT_OF_RANGE: [string, string][] = [
  ["year 10000", "make_timestamptz(10000, 1, 1, 0, 0, 0, 'UTC')"],
  ["infinity", "'infinity'::timestamptz"],
  ["-infinity", "'-infinity'::timestamptz"],
  ["BC", "make_timestamptz(-1, 1, 1, 0, 0, 0, 'UTC')"],
];
const INVALID_ROWS: [string, string][] = [
  ...(["DRAFT", "ARCHIVED", "PUBLISHED"] as const).flatMap((state) =>
    OUT_OF_RANGE.map(([name, value]): [string, string] => [
      `${state} with published_at ${name}`,
      `state = '${state}', published_at = ${value}`,
    ]),
  ),
  ["PUBLISHED with no published_at", "state = 'PUBLISHED', published_at = NULL"],
];
const corrupt = async (sql: string) => {
  const result = await admin.query(
    `UPDATE app.announcements SET ${sql} WHERE public_ref = $1::uuid`,
    [TARGET],
  );
  expect(result.rowCount).toBe(1);
};
/** What the public reads answer, a thrown error included: it must not change either. */
const publicView = async () => {
  const reads = dbPackage.createPublicContentRepository(runtime.pool);
  const settle = (read: Promise<unknown>) =>
    read.then(
      (value) => value,
      (error: unknown) => ({ threw: (error as Error).name }),
    );
  return [
    await settle(reads.listPublishedAnnouncements()),
    await settle(reads.readPublishedAnnouncement(TARGET)),
  ];
};
const recording = (answer: (call: number) => boolean = () => true) => {
  const seen: AnnouncementRowLike[] = [];
  return {
    seen,
    acceptsDetail: (detail: AnnouncementRowLike): boolean => {
      seen.push(structuredClone(detail));
      return answer(seen.length);
    },
  };
};

describe("TC-API-ADM-CNT-013-106 a stored row the response schema refuses, read under the lock or produced by the write, is 500 for every command and writes nothing (API-ADM-READ-004, UCR-110-031, SPEC-160 §36.1, API-IDM-004)", () => {
  it.each(INVALID_ROWS)(
    "TC-API-ADM-CNT-013-106 (a)(c) %s: every command (transition, NOOP and refused combination) is 500 with nothing written; once the row is valid the same key is a first request",
    async (label, sql) => {
      for (const { command, from, target, operationId } of TRANSITIONS) {
        await resetWorld();
        await seedTarget();
        await corrupt(sql);
        const before = await world();
        const view = await publicView();
        const at = `${label} ${command}`;
        expect(
          await repository().changeAnnouncementPublication(
            publicationInput(command, { acceptsDetail: SCHEMA_ACCEPTS }),
          ),
          at,
        ).toEqual({ status: "stored_value_invalid" });
        await expectError(await appFor().run(command), 500, "INTERNAL_ERROR", at);
        expect(await world(), at).toEqual(before);
        expect(await publicView(), at).toEqual(view);
        await corrupt(
          `state = '${from}', published_at = ${from === "DRAFT" ? "NULL" : `'${PUBLISHED_AT}'::timestamptz`}`,
        );
        expect(await dataOf(await appFor().run(command)), at).toMatchObject({ state: target });
        await expectOneMutation(operationId, from, target, "COMMITTED", changedFieldsOf(command));
      }
    },
  );

  it.each([
    ["updated_at infinity", "updated_at = 'infinity'::timestamptz"],
    ["updated_at year 10000", "updated_at = make_timestamptz(10000, 1, 1, 0, 0, 0, 'UTC')"],
    ["updated_at -infinity", "updated_at = '-infinity'::timestamptz"],
    [
      "ARCHIVED with updated_at infinity",
      "state = 'ARCHIVED', updated_at = 'infinity'::timestamptz",
    ],
  ])(
    "TC-API-ADM-CNT-013-106 (b) %s: no expected_updated_at can match, and every command is 500, not 409, with nothing written",
    async (label, sql) => {
      await seedTarget();
      await corrupt(sql);
      const before = await world();
      for (const { command } of TRANSITIONS)
        for (const [index, expected] of [SEEDED_WIRE, "9999-12-31T23:59:59.999Z"].entries()) {
          const at = `${label} ${command} ${expected}`;
          await expectError(
            await appFor().run(command, expected, `${KEY}-b${index}`),
            500,
            "INTERNAL_ERROR",
            at,
          );
          expect(await world(), at).toEqual(before);
        }
    },
  );

  it.each(TRANSITIONS)(
    "TC-API-ADM-CNT-013-106 (d) $command: a transition asks about the locked row and then about the written row; a false answer to either rolls everything back",
    async ({ command, from, target }) => {
      await seedTarget({ state: from });
      const before = await world();
      for (const refusedCall of [1, 2]) {
        const check = recording((call) => call !== refusedCall);
        expect(
          await repository().changeAnnouncementPublication(
            publicationInput(command, { acceptsDetail: check.acceptsDetail }),
          ),
          `${refusedCall}`,
        ).toEqual({ status: "stored_value_invalid" });
        expect(check.seen, `${refusedCall}`).toHaveLength(refusedCall);
        expect(await world(), `${refusedCall}`).toEqual(before);
      }
      const check = recording();
      expect(
        await repository().changeAnnouncementPublication(
          publicationInput(command, { acceptsDetail: check.acceptsDetail }),
        ),
      ).toMatchObject({ status: "transitioned", announcement: { state: target } });
      expect(check.seen).toHaveLength(2);
      const [locked, written] = check.seen as [AnnouncementRowLike, AnnouncementRowLike];
      const lockedPublishedAt = from === "DRAFT" ? null : PUBLISHED_WIRE;
      expect(locked).toMatchObject({
        announcementRef: TARGET,
        state: from,
        publishedAt: lockedPublishedAt,
        updatedAt: SEEDED_WIRE,
      });
      expect(written).toMatchObject({ announcementRef: TARGET, state: target });
      expect(written.updatedAt > SEEDED_WIRE).toBe(true);
      if (command === "publish") expect(written.publishedAt).not.toBeNull();
      else expect(written.publishedAt).toBe(lockedPublishedAt);
    },
  );

  it.each([
    ["publish NOOP", "publish", "PUBLISHED", SEEDED_WIRE, "unchanged"],
    ["archive NOOP", "archive", "ARCHIVED", SEEDED_WIRE, "unchanged"],
    ["restore-draft NOOP", "restore-draft", "DRAFT", SEEDED_WIRE, "unchanged"],
    ["publish of ARCHIVED", "publish", "ARCHIVED", SEEDED_WIRE, "state_conflict"],
    ["publish mismatch", "publish", "DRAFT", WRONG, "state_conflict"],
    ["archive mismatch", "archive", "PUBLISHED", WRONG, "state_conflict"],
    ["restore-draft mismatch", "restore-draft", "ARCHIVED", WRONG, "state_conflict"],
  ] as const)(
    "TC-API-ADM-CNT-013-106 (d) %s asks once, about the locked row, and a false answer is stored_value_invalid instead",
    async (_label, command, state, expected, status) => {
      await seedTarget({ state });
      const before = await world();
      const refused = recording(() => false);
      expect(
        await repository().changeAnnouncementPublication(
          publicationInput(command, { expected, acceptsDetail: refused.acceptsDetail }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
      expect(refused.seen).toHaveLength(1);
      expect(await world()).toEqual(before);
      const check = recording();
      expect(
        await repository().changeAnnouncementPublication(
          publicationInput(command, { expected, acceptsDetail: check.acceptsDetail }),
        ),
      ).toMatchObject({ status });
      expect(check.seen).toHaveLength(1);
      expect(check.seen[0]).toMatchObject({ state, updatedAt: SEEDED_WIRE });
    },
  );

  it("TC-API-ADM-CNT-013-106 (d) an unknown reference asks nothing", async () => {
    await seedTarget();
    const check = recording();
    expect(
      await repository().changeAnnouncementPublication(
        publicationInput("publish", {
          announcementRef: ref(0xcff),
          acceptsDetail: check.acceptsDetail,
        }),
      ),
    ).toEqual({ status: "not_found" });
    expect(check.seen).toEqual([]);
  });

  it.each(TRANSITIONS)(
    "TC-API-ADM-CNT-013-106 (e) $command: a valid row whose advanced updated_at would leave year 9999 is 500 after the write, and nothing is left",
    async ({ command, from }) => {
      const LAST = "9999-12-31T23:59:59.999Z";
      await seedTarget({ state: from, updatedAt: "9999-12-31T23:59:59.999000Z" });
      const before = await world();
      const check = recording();
      // The answer is from the real schema on the second call: the written row.
      expect(
        await repository().changeAnnouncementPublication(
          publicationInput(command, {
            expected: LAST,
            acceptsDetail: (detail) => check.acceptsDetail(detail) && SCHEMA_ACCEPTS(detail),
          }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
      expect(check.seen).toHaveLength(2);
      expect(check.seen[0]?.updatedAt).toBe(LAST);
      expect(SCHEMA_ACCEPTS(check.seen[1] as AnnouncementRowLike)).toBe(false);
      await expectError(await appFor().run(command, LAST), 500, "INTERNAL_ERROR", command);
      expect(await world()).toEqual(before);
    },
  );

  it.each([
    ["year 10000", "published_at = make_timestamptz(10000, 1, 1, 0, 0, 0, 'UTC')"],
    ["infinity", "published_at = 'infinity'::timestamptz"],
    ["-infinity", "published_at = '-infinity'::timestamptz"],
    ["PUBLISHED with no published_at", "state = 'PUBLISHED', published_at = NULL"],
    ["updated_at infinity", "updated_at = 'infinity'::timestamptz"],
  ])(
    "TC-API-ADM-CNT-013-106 (f) %s: the replay of a success whose row no longer fits is 500 and adds nothing",
    async (label, sql) => {
      await seedTarget();
      await dataOf(await appFor().run("publish"));
      await corrupt(sql);
      const before = await world();
      expect(
        await repository().changeAnnouncementPublication(
          publicationInput("publish", { acceptsDetail: SCHEMA_ACCEPTS }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
      await expectError(await appFor().run("publish"), 500, "INTERNAL_ERROR", label);
      expect(await world()).toEqual(before);
    },
  );
});

describe("TC-API-ADM-CNT-013-107 a command names its row and does not judge the number of Events (API-ADM-READ-004 の2, API-IDM-007)", () => {
  it("TC-API-ADM-CNT-013-107 with two Events a publish, its NOOP, an archive, a restore-draft and a replay are 200; the replay adds nothing", async () => {
    await seedTarget();
    await insertEvent(admin, { ref: OTHER_EVENT_REF });
    const app = appFor();
    const published = await dataOf(await app.run("publish", SEEDED_WIRE, `${KEY}-1`));
    expect(published.state).toBe("PUBLISHED");
    await dataOf(await app.run("publish", SEEDED_WIRE, `${KEY}-2`));
    const archived = await dataOf(
      await app.run("archive", published.updated_at as string, `${KEY}-3`),
    );
    expect(archived.state).toBe("ARCHIVED");
    const restored = await dataOf(
      await app.run("restore-draft", archived.updated_at as string, `${KEY}-4`),
    );
    expect(restored.state).toBe("DRAFT");
    const before = await world();
    expect(await dataOf(await app.run("publish", SEEDED_WIRE, `${KEY}-1`))).toEqual(restored);
    expect(await world()).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-013-108 updated_at moves past its previous millisecond even when the transaction time does not, and a NOOP keeps it (DB-TIM-004, SPEC-110 §46.1 の3, DB-TIM-003)", () => {
  it("TC-API-ADM-CNT-013-108 with the stored instant ahead of the clock, publish and restore-draft advance it by one millisecond each, the older precondition is 409 and a NOOP changes nothing", async () => {
    await seedTarget({ updatedAt: "2099-01-01T00:00:00.123456Z" });
    const app = appFor();
    const first = await dataOf(await app.run("publish", "2099-01-01T00:00:00.123Z", `${KEY}-1`));
    expect(first.updated_at).toBe("2099-01-01T00:00:00.124Z");
    expect(await updatedAtMicros()).toBe("2099-01-01T00:00:00.124000Z");
    const second = await dataOf(
      await app.run("restore-draft", "2099-01-01T00:00:00.124Z", `${KEY}-2`),
    );
    expect(second.updated_at).toBe("2099-01-01T00:00:00.125Z");
    await expectError(
      await app.run("archive", "2099-01-01T00:00:00.124Z", `${KEY}-3`),
      409,
      "STATE_CONFLICT",
      "stale",
    );
    expect(await updatedAtMicros()).toBe("2099-01-01T00:00:00.125000Z");
    await setUpdatedAtMicros(admin, "app.announcements", TARGET, "2099-01-01T00:00:00.125456Z");
    await dataOf(await app.run("restore-draft", "2099-01-01T00:00:00.000Z", `${KEY}-4`));
    expect(await updatedAtMicros()).toBe("2099-01-01T00:00:00.125456Z");
  });
});
