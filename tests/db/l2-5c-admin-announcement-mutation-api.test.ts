// PR-L2-5c-2 C1 (TC-API-ADM-CNT-011-101 .. 105, TC-API-ADM-CNT-012-101 .. 107 and the database half of 012-201 / 202, G3 / G4
// on a real PostgreSQL 17): API-ADM-CNT-011 (POST /api/v1/admin/announcements) and API-ADM-CNT-012 (PATCH .../{announcement_ref}),
// SPEC-110 §46, §46.1, §18.1, §41 API-ADM-READ-004, SPEC-100 DB-TIM-002 / 004, DB-STA-002, SPEC-160 §36.1, §37, §42: createApp with
// the Announcement administration repository on the app_api_runtime role (verified TLS), the in-memory rate limit and a stub
// Administrator Principal whose Business Profile is a real row, plus the repository itself where the outcome is not visible over
// HTTP. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written
// before the repository functions and the routes exist, so each case fails until PR-L2-5c-2 C3 / C4.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { adminAnnouncementDetailSchema } from "../../packages/api-contract/src/index.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import {
  type AnnouncementCreateInputLike,
  type AnnouncementCreateResultLike,
  type AnnouncementRowLike,
  type AnnouncementUpdateInputLike,
  type AnnouncementUpdateResultLike,
  DETAIL_KEYS,
  detailData,
  KEY,
  mutationHeaders,
  OTHER_KEY,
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
const SEEDED_AT = "2026-11-10T00:00:00.456999Z";
const SEEDED_WIRE = "2026-11-10T00:00:00.456Z";
const OLD_TITLE = "synthetic-old-title";
const OLD_BODY = "synthetic-old-body\nline two";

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
beforeEach(async () => {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
  await admin.query("DELETE FROM app.business_profiles WHERE public_ref = $1::uuid", [
    ADMIN_PROFILE,
  ]);
  await admin.query(
    "INSERT INTO app.business_profiles(public_ref, auth_subject) VALUES ($1::uuid, $2::uuid)",
    [ADMIN_PROFILE, ADMIN_SUBJECT],
  );
});

type Repository = {
  createAnnouncement(input: AnnouncementCreateInputLike): Promise<AnnouncementCreateResultLike>;
  updateAnnouncement(input: AnnouncementUpdateInputLike): Promise<AnnouncementUpdateResultLike>;
};

/** createAnnouncementAdminRepository(pool), with the functions of PR-L2-5c-2 C3 checked by name. */
function repositoryOn(pool: Pool): Repository {
  const repository = dbPackage.createAnnouncementAdminRepository(pool) as unknown as Repository;
  for (const name of ["createAnnouncement", "updateAnnouncement"] as const)
    if (typeof repository[name] !== "function")
      throw new Error(`the Announcement repository has no ${name} yet`);
  return repository;
}
const repository = () => repositoryOn(runtime.pool);

const ACCEPT = () => true;
/** The check the service hands the repository: the response schema of API-ADM-CNT-010 over the wire form of the detail. */
const SCHEMA_ACCEPTS = (detail: AnnouncementRowLike): boolean =>
  adminAnnouncementDetailSchema.safeParse(detailData(detail)).success;
const claimOf = (
  operationId: "API-ADM-CNT-011" | "API-ADM-CNT-012",
  key: string,
  params: Record<string, string>,
  body: unknown,
) => ({
  principalProfileRef: ADMIN_PROFILE,
  operationId,
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({ params, query: {}, body }),
});
const auditContext = () => ({ requestId: randomUUID(), operationExecutionId: randomUUID() });
const createInput = (
  overrides: Partial<AnnouncementCreateInputLike> & { key?: string } = {},
): AnnouncementCreateInputLike => {
  const { key = KEY, ...rest } = overrides;
  const title = rest.title ?? "synthetic-created-title";
  const body = rest.body ?? "synthetic-created-body";
  return {
    claim: claimOf("API-ADM-CNT-011", key, {}, { title, body }),
    actorProfileRef: ADMIN_PROFILE,
    title,
    body,
    audit: auditContext(),
    acceptsDetail: ACCEPT,
    ...rest,
  };
};
const updateInput = (
  changes: { title?: string; body?: string },
  options: {
    key?: string;
    expected?: string;
    announcementRef?: string;
    acceptsDetail?: AnnouncementUpdateInputLike["acceptsDetail"];
  } = {},
): AnnouncementUpdateInputLike => {
  const { key = KEY, expected = SEEDED_WIRE, announcementRef = TARGET } = options;
  return {
    claim: claimOf(
      "API-ADM-CNT-012",
      key,
      { announcement_ref: announcementRef },
      { ...changes, expected_updated_at: expected },
    ),
    actorProfileRef: ADMIN_PROFILE,
    announcementRef,
    changes,
    expectedUpdatedAt: expected,
    audit: auditContext(),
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
  const send = async (
    method: "POST" | "PATCH",
    path: string,
    body: unknown,
    key: string,
  ): Promise<Response> =>
    app.request(
      `${API}${path}`,
      { method, headers: mutationHeaders(key), body: JSON.stringify(body) },
      peer(),
    );
  return {
    records,
    metrics,
    create: (body: unknown, key: string = KEY) =>
      send("POST", "/api/v1/admin/announcements", body, key),
    update: (announcementRef: string, body: unknown, key: string = KEY) =>
      send("PATCH", `/api/v1/admin/announcements/${announcementRef}`, body, key),
  };
}

type Envelope = {
  data?: Record<string, unknown>;
  error?: { code: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
const dataOf = async (res: Response, status: number): Promise<Record<string, unknown>> => {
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
/** Every row the two Operations may write. */
const world = async () => ({
  rows: await announcements(),
  audits: await audits(),
  records: await records(),
});
const EMPTY_WRITES = { audits: [], records: [] };

async function oneEvent(): Promise<string> {
  return insertEvent(admin, { ref: EVENT_REF });
}
async function seedTarget(
  seed: {
    state?: State;
    publishedAt?: string | null;
    title?: string;
    body?: string;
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
      seed.publishedAt === undefined
        ? state === "DRAFT"
          ? null
          : "2026-11-05T00:00:00.250999Z"
        : seed.publishedAt,
    title: seed.title ?? OLD_TITLE,
    body: seed.body ?? OLD_BODY,
  });
  await setUpdatedAtMicros(
    admin,
    "app.announcements",
    announcementRef,
    seed.updatedAt ?? SEEDED_AT,
  );
  return eventId;
}

const createdAudit = (
  targetRef: unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  audit_event_type: "PRIVILEGED_OPERATION",
  actor_type: "ADMINISTRATOR",
  actor_ref: ADMIN_PROFILE,
  effective_role: "ADMINISTRATOR",
  capability: "public_content.manage",
  operation_id: "API-ADM-CNT-011",
  target_type: "PUBLIC_CONTENT",
  target_ref: targetRef,
  precondition_result: "PASSED",
  audit_result: "COMMITTED",
  before_state: null,
  after_state: "DRAFT",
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

/** Rows every database constraint accepts and the response schema refuses (fixed SQL). */
const INVALID_SQL: [string, string][] = [
  ["year 10000", "published_at = make_timestamptz(10000, 1, 1, 0, 0, 0, 'UTC')"],
  ["infinity PUBLISHED", "state = 'PUBLISHED', published_at = 'infinity'::timestamptz"],
  ["-infinity", "published_at = '-infinity'::timestamptz"],
  [
    "BC PUBLISHED",
    "state = 'PUBLISHED', published_at = make_timestamptz(-1, 1, 1, 0, 0, 0, 'UTC')",
  ],
  ["PUBLISHED with no published_at", "state = 'PUBLISHED', published_at = NULL"],
];
const makeInvalid = async (announcementRef: string, sql: string) => {
  const result = await admin.query(
    `UPDATE app.announcements SET ${sql} WHERE public_ref = $1::uuid`,
    [announcementRef],
  );
  expect(result.rowCount).toBe(1);
};

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${label}`);
}

describe("TC-API-ADM-CNT-011-101 a create inserts one DRAFT Announcement with one replay record and one COMMITTED Audit Event in one transaction (API-ADM-CNT-011, API-IDM-004, API-IDM-005, API-IDM-006, API-IDM-007, API-IDM-010, DB-TIM-002, OBS-AUD-006)", () => {
  const BODY = { title: "  synthetic-new-title  ", body: "\nsynthetic-new-body\nsecond\n" };

  it("TC-API-ADM-CNT-011-101 (a) 201 with the six-key DRAFT detail; the row, the record and the Audit Event agree, the values are trimmed and no column of the Audit Event holds them", async () => {
    const eventId = await oneEvent();
    const app = appFor();
    const data = await dataOf(await app.create(BODY), 201);
    expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
    expect(data).toMatchObject({
      title: "synthetic-new-title",
      body: "synthetic-new-body\nsecond",
      state: "DRAFT",
      published_at: null,
    });
    const rows = await announcements();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      public_ref: data.announcement_ref,
      event_id: eventId,
      title: "synthetic-new-title",
      body: "synthetic-new-body\nsecond",
      state: "DRAFT",
      published_at: null,
    });
    expect(rows[0]?.updated_at).toBe(rows[0]?.created_at);
    expect(data.updated_at).toBe(
      new Date(
        (
          await readUpdatedAtMicros(admin, "app.announcements", data.announcement_ref as string)
        ).replace(/\d{3}Z$/, "Z"),
      ).toISOString(),
    );
    const [record] = await records();
    expect(await records()).toHaveLength(1);
    expect(record).toMatchObject({
      operation_id: "API-ADM-CNT-011",
      refs: [data.announcement_ref],
    });
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject(createdAudit(data.announcement_ref));
    expect(changedFields(events[0])).toEqual(["body", "title"]);
    // DB-TIM-002: the row and its Audit Event carry the one transaction time.
    expect(
      (
        await admin.query(
          `SELECT bool_and(a.occurred_at = n.created_at) AS same FROM app.audit_events a
             JOIN app.announcements n ON n.public_ref::text = a.target_ref`,
        )
      ).rows[0].same,
    ).toBe(true);
    noValueIn(events, ["synthetic-new-title", "synthetic-new-body", KEY]);
    noValueIn(app.records, ["synthetic-new-title", "synthetic-new-body", KEY]);
    expect(auditWriteFailures(app.records)).toEqual([]);
  });

  it("TC-API-ADM-CNT-011-101 (b) the same key replays 200 with the current detail and adds nothing (the trimmed-equal body too); another body is 409 IDEMPOTENCY_KEY_REUSED; another key makes a second Announcement", async () => {
    await oneEvent();
    const app = appFor();
    const first = await dataOf(await app.create(BODY), 201);
    const before = await world();
    for (const body of [
      BODY,
      { title: "synthetic-new-title", body: "synthetic-new-body\nsecond" },
    ]) {
      expect(await dataOf(await app.create(body), 200)).toEqual(first);
      expect(await world()).toEqual(before);
    }
    await admin.query("UPDATE app.announcements SET state = 'ARCHIVED'");
    expect(await dataOf(await app.create(BODY), 200)).toMatchObject({ state: "ARCHIVED" });
    await expectError(
      await app.create({ ...BODY, title: "synthetic-other-title" }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "reused",
    );
    expect(await records()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    await dataOf(await app.create(BODY, OTHER_KEY), 201);
    expect(await announcements()).toHaveLength(2);
    expect(await records()).toHaveLength(2);
    expect(await audits()).toHaveLength(2);
  });

  it("TC-API-ADM-CNT-011-101 (c) two concurrent creates with the same key are one 201 and one 200 with one row, one record and one Audit Event", async () => {
    await oneEvent();
    const barrier = await installRoleClaimBarrier(admin, "API-ADM-CNT-011");
    let settled: Response[];
    try {
      await barrier.hold();
      const app = appFor();
      const first = app.create(BODY);
      await waitFor(async () => (await barrier.reached()) >= 1, "the first claim");
      const second = app.create(BODY);
      await waitFor(
        async () => (await rowOrIndexLockWaiters(admin)) >= 1,
        "the second claim waits",
      );
      await barrier.release();
      settled = await Promise.all([first, second]);
    } finally {
      await barrier.remove();
    }
    expect(settled.map((res) => res.status).sort()).toEqual([200, 201]);
    expect(await announcements()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });
});

/** The Audit failure and unknown-outcome cases of one Operation (v2.5, the form of L2-5a TC-API-ADM-CNT-002-005). */
interface Subject {
  readonly operationId: "API-ADM-CNT-011" | "API-ADM-CNT-012";
  seed(): Promise<void>;
  call(repo: Repository): Promise<AnnouncementCreateResultLike | AnnouncementUpdateResultLike>;
  http(app: ReturnType<typeof appFor>): Promise<Response>;
  readonly successStatus: number;
  /** What the first committed request leaves; `seeded` are the rows before it (SPEC-110 §46.1 の5 (b)・10, API-IDM-004). */
  expectCommitted(seeded: StoredAnnouncement[]): Promise<void>;
}

function auditFailureCases(label: string, subject: Subject): void {
  /** Faults whose failure ends the transaction at the Audit INSERT: repository result and HTTP answer. */
  const failing: [string, "temporary" | "unexpected", () => Promise<() => Promise<void>>][] = [
    [
      "57014",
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
      "40001 on every attempt",
      "temporary",
      async () => {
        const fault = await installAnnouncementStatementFault(
          admin,
          "app.audit_events",
          "BEFORE INSERT",
          "40001",
          "always",
        );
        return async () => {
          try {
            expect(await fault.raised()).toBeGreaterThan(1);
          } finally {
            await fault.remove();
          }
        };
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

  it.each(failing)(
    `${label} %s: the repository reports audit_write_failed (%s), nothing is written, and the app answers with one log and one metric`,
    async (_name, failure, arm) => {
      await subject.seed();
      const before = await world();
      let restore = await arm();
      try {
        expect(await subject.call(repository())).toEqual({ status: "audit_write_failed", failure });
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
        await expectError(await subject.http(app), status, code, failure);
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
      // The same key sent again without the fault is judged as a first request (nothing was recorded).
      expect((await subject.http(appFor())).status).toBe(subject.successStatus);
      expect(await audits()).toHaveLength(1);
      expect(await records()).toHaveLength(1);
      await subject.expectCommitted(before.rows);
    },
  );

  it(`${label} 40001 once that succeeds on the retry is a success with one Audit Event, not an Audit persistence failure`, async () => {
    await subject.seed();
    const fault = await installAnnouncementStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    const app = appFor();
    try {
      expect((await subject.http(app)).status).toBe(subject.successStatus);
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await audits()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(app.metrics.calls).toEqual([]);
  });

  it(`${label} when the retry after a failed Audit insert fails before its callback (the connection), the result is unavailable, not audit_write_failed`, async () => {
    await subject.seed();
    const before = await world();
    const flaky = failingConnectPool(runtime.pool, 2);
    const fault = await installAnnouncementStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    try {
      expect(await subject.call(repositoryOn(flaky.pool))).toEqual({ status: "unavailable" });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(flaky.connects()).toBe(2);
    expect(await world()).toEqual(before);
  });

  it(`${label} the transaction deadline reached while the Audit insert runs is audit_write_failed (temporary): the deadline ends the transaction with its own error, not the insert's; nothing is written`, async () => {
    await subject.seed();
    const before = await world();
    // The claim takes 4.5 s and the Audit insert another 4.5 s: the 8 s deadline falls inside the insert.
    const delays: { remove(): Promise<void> }[] = [];
    try {
      delays.push(await installAnnouncementInsertDelay(admin, "app.idempotency_records", 4.5));
      delays.push(await installAnnouncementInsertDelay(admin, "app.audit_events", 4.5));
      expect(await subject.call(repository())).toEqual({
        status: "audit_write_failed",
        failure: "temporary",
      });
    } finally {
      for (const delay of delays.reverse()) await delay.remove();
    }
    expect(await world()).toEqual(before);
  }, 30_000);

  it(`${label} the transaction deadline reached after the Audit insert succeeded (in the record's UPDATE) is unavailable, not audit_write_failed`, async () => {
    await subject.seed();
    const before = await world();
    const delays: { remove(): Promise<void> }[] = [];
    try {
      delays.push(await installAnnouncementInsertDelay(admin, "app.idempotency_records", 4.5));
      delays.push(
        await installAnnouncementInsertDelay(
          admin,
          "app.idempotency_records",
          4.5,
          "BEFORE UPDATE",
        ),
      );
      expect(await subject.call(repository())).toEqual({ status: "unavailable" });
    } finally {
      for (const delay of delays.reverse()) await delay.remove();
    }
    expect(await world()).toEqual(before);
  }, 30_000);

  it(`${label} when the Audit insert fails with 40001 and the retry reaches the deadline before its own insert (a connection that never comes), the result is unavailable, not audit_write_failed`, async () => {
    await subject.seed();
    const before = await world();
    const hanging = hangingConnectPool(runtime.pool, 2);
    const fault = await installAnnouncementStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    try {
      expect(await subject.call(repositoryOn(hanging.pool))).toEqual({ status: "unavailable" });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(hanging.connects()).toBe(2);
    expect(await world()).toEqual(before);
  }, 30_000);

  it(`${label} a write after the Audit Event that fails (P0001 on the record's UPDATE) throws as before and is not audit_write_failed; nothing is written and no Audit failure is logged`, async () => {
    await subject.seed();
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
      await expect(subject.call(repository())).rejects.toMatchObject({ code: "P0001" });
      await expectError(await subject.http(app), 500, "INTERNAL_ERROR", "P0001");
    } finally {
      await fault.remove();
    }
    expect(await world()).toEqual(before);
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(app.metrics.calls).toEqual([]);
  });

  it(`${label} FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK is commit_unknown / 503 with no Audit failure log, and the same key converges on the committed result`, async () => {
    const target = new URL(runtimeUrl.href);
    for (const viaHttp of [false, true]) {
      await admin.query("DELETE FROM app.idempotency_records");
      await admin.query("DELETE FROM app.audit_events");
      await resetPublicContent(admin);
      await subject.seed();
      const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
      const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
      lossy.on("error", () => undefined);
      const app = appFor(lossy);
      try {
        if (viaHttp)
          await expectError(await subject.http(app), 503, "DATABASE_TEMPORARY_FAILURE", "drop_ack");
        else expect(await subject.call(repositoryOn(lossy))).toEqual({ status: "commit_unknown" });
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
      expect((await subject.http(appFor())).status).toBe(200);
      expect(await world()).toEqual(committed);
    }
  });
}

describe("TC-API-ADM-CNT-011-102 a create whose Audit Event cannot be written leaves nothing and reports audit_write_failed, and a lost COMMIT answer is commit_unknown (OBS-AUD-007, API-IDM-004, SPEC-160 §36.1, §42, OBS-ALT-035, FP.AUDIT.INSERT_FAILURE, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  it("TC-API-ADM-CNT-011-102 the transaction deadline reached before the Audit insert starts (in the Announcement INSERT) is unavailable, not audit_write_failed", async () => {
    await oneEvent();
    const before = await world();
    const delays: { remove(): Promise<void> }[] = [];
    try {
      delays.push(await installAnnouncementInsertDelay(admin, "app.idempotency_records", 4.5));
      delays.push(await installAnnouncementInsertDelay(admin, "app.announcements", 4.5));
      expect(await repository().createAnnouncement(createInput())).toEqual({
        status: "unavailable",
      });
    } finally {
      for (const delay of delays.reverse()) await delay.remove();
    }
    expect(await world()).toEqual(before);
  }, 30_000);

  auditFailureCases("TC-API-ADM-CNT-011-102", {
    operationId: "API-ADM-CNT-011",
    seed: async () => {
      await oneEvent();
    },
    call: (repo) => repo.createAnnouncement(createInput()),
    http: (app) => app.create({ title: "synthetic-created-title", body: "synthetic-created-body" }),
    successStatus: 201,
    expectCommitted: async () => {
      const rows = await announcements();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        title: "synthetic-created-title",
        body: "synthetic-created-body",
        state: "DRAFT",
      });
      const [event] = await audits();
      expect(event).toMatchObject(createdAudit(rows[0]?.public_ref));
      expect(changedFields(event)).toEqual(["body", "title"]);
    },
  });
});

describe("TC-API-ADM-CNT-011-103 a create needs exactly one Event: none is 409 STATE_CONFLICT, two or more are 500, and nothing is written (SPEC-110 §46.1 の8, API-ADM-READ-004)", () => {
  it("TC-API-ADM-CNT-011-103 with no Event: state_conflict and 409; with two: internal and 500; no row, record or Audit Event either way", async () => {
    expect(await repository().createAnnouncement(createInput())).toEqual({
      status: "state_conflict",
    });
    await expectError(
      await appFor().create({ title: "synthetic-title", body: "synthetic-body" }),
      409,
      "STATE_CONFLICT",
      "none",
    );
    expect(await world()).toEqual({ rows: [], ...EMPTY_WRITES });
    await oneEvent();
    await insertEvent(admin, { ref: OTHER_EVENT_REF });
    expect(await repository().createAnnouncement(createInput())).toEqual({ status: "internal" });
    await expectError(
      await appFor().create({ title: "synthetic-title", body: "synthetic-body" }),
      500,
      "INTERNAL_ERROR",
      "two",
    );
    expect(await world()).toEqual({ rows: [], ...EMPTY_WRITES });
  });
});

describe("TC-API-ADM-CNT-011-104 a create whose detail is refused, or whose check throws, leaves nothing, not even the claim (API-ADM-READ-004, UCR-110-031)", () => {
  it("TC-API-ADM-CNT-011-104 acceptsDetail false is stored_value_invalid with no row, record or Audit Event, and the same key is then a first request; a throwing check throws and leaves nothing", async () => {
    await oneEvent();
    expect(
      await repository().createAnnouncement(createInput({ acceptsDetail: () => false })),
    ).toEqual({ status: "stored_value_invalid" });
    expect(await world()).toEqual({ rows: [], ...EMPTY_WRITES });
    const failure = new Error("synthetic acceptsDetail failure");
    await expect(
      repository().createAnnouncement(
        createInput({
          acceptsDetail: () => {
            throw failure;
          },
        }),
      ),
    ).rejects.toBe(failure);
    expect(await world()).toEqual({ rows: [], ...EMPTY_WRITES });
    const created = await repository().createAnnouncement(createInput());
    expect(created.status).toBe("created");
    expect(await announcements()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });
});

describe("TC-API-ADM-CNT-011-105 a replay of a create whose row no longer fits the response schema is 500 and writes nothing (API-ADM-READ-004, API-IDM-006)", () => {
  it.each(INVALID_SQL)(
    "TC-API-ADM-CNT-011-105 %s: the replay is stored_value_invalid and 500; no record and no Audit Event is added and the row stays",
    async (label, sql) => {
      await oneEvent();
      const input = createInput();
      const created = await repository().createAnnouncement(input);
      expect(created.status).toBe("created");
      const announcementRef = (created as { announcement: AnnouncementRowLike }).announcement
        .announcementRef;
      await makeInvalid(announcementRef, sql);
      const before = await world();
      expect(
        await repository().createAnnouncement({ ...input, acceptsDetail: SCHEMA_ACCEPTS }),
      ).toEqual({ status: "stored_value_invalid" });
      await expectError(
        await appFor().create({ title: input.title, body: input.body }),
        500,
        "INTERNAL_ERROR",
        label,
      );
      expect(await world()).toEqual(before);
    },
  );
});

describe("TC-API-ADM-CNT-012-101 the order of judgement: 404, ARCHIVED, expected_updated_at, NOOP, update; a refusal changes nothing (API-ADM-CNT-012, DB-STA-002, SPEC-110 §46.1 の4)", () => {
  const WRONG = "2026-11-10T00:00:00.457Z";

  it("TC-API-ADM-CNT-012-101 (a) an unknown reference is 404, an ARCHIVED row is 409 even with a matching precondition and unchanged values, and a mismatch is 409 even with unchanged values, before NOOP; year 0000 is 409", async () => {
    await seedTarget({ state: "DRAFT" });
    let before = await world();
    await expectError(
      await appFor().update(ref(0xcff), { title: "x", expected_updated_at: SEEDED_WIRE }),
      404,
      "RESOURCE_NOT_FOUND",
      "unknown",
    );
    expect(
      await repository().updateAnnouncement(
        updateInput({ title: "x" }, { announcementRef: ref(0xcff) }),
      ),
    ).toEqual({
      status: "not_found",
    });
    for (const [label, body] of [
      ["mismatch", { title: "synthetic-new", expected_updated_at: WRONG }],
      ["mismatch, same values", { title: OLD_TITLE, expected_updated_at: WRONG }],
      ["year 0000", { title: "synthetic-new", expected_updated_at: "0000-01-01T00:00:00.000Z" }],
    ] as const) {
      await expectError(await appFor().update(TARGET, body), 409, "STATE_CONFLICT", label);
      expect(await world(), label).toEqual(before);
    }
    await resetPublicContent(admin);
    await seedTarget({ state: "ARCHIVED" });
    before = await world();
    for (const title of ["synthetic-new", OLD_TITLE]) {
      await expectError(
        await appFor().update(TARGET, { title, expected_updated_at: SEEDED_WIRE }),
        409,
        "STATE_CONFLICT",
        `archived ${title}`,
      );
      expect(await world()).toEqual(before);
    }
    expect(await repository().updateAnnouncement(updateInput({ title: "x" }))).toEqual({
      status: "state_conflict",
    });
  });

  it("TC-API-ADM-CNT-012-101 (b) a PUBLISHED row with a mismatch is 409; a matching update keeps state and published_at", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const before = await world();
    await expectError(
      await appFor().update(TARGET, { title: "synthetic-new", expected_updated_at: WRONG }),
      409,
      "STATE_CONFLICT",
      "published mismatch",
    );
    expect(await world()).toEqual(before);
    const data = await dataOf(
      await appFor().update(TARGET, { title: "synthetic-new", expected_updated_at: SEEDED_WIRE }),
      200,
    );
    expect(data).toMatchObject({
      title: "synthetic-new",
      body: OLD_BODY,
      state: "PUBLISHED",
      published_at: "2026-11-05T00:00:00.250Z",
    });
    expect((await announcements())[0]).toMatchObject({
      state: "PUBLISHED",
      published_at: before.rows[0]?.published_at,
    });
  });

  it("TC-API-ADM-CNT-012-101 (c) a replay of the same key after a success is 200 with the current detail although updated_at moved and the row was archived, and writes nothing; the same key with another body is 409 IDEMPOTENCY_KEY_REUSED", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const app = appFor();
    const request = { title: "synthetic-new", expected_updated_at: SEEDED_WIRE };
    await dataOf(await app.update(TARGET, request), 200);
    await admin.query("UPDATE app.announcements SET state = 'ARCHIVED'");
    const before = await world();
    const replay = await dataOf(await app.update(TARGET, request), 200);
    expect(replay).toMatchObject({ title: "synthetic-new", state: "ARCHIVED" });
    expect(await world()).toEqual(before);
    await expectError(
      await app.update(TARGET, { ...request, title: "synthetic-other" }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "reused",
    );
    expect(await world()).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-012-102 concurrent updates are serialized on the row (DB-STA-002, API-IDM-009)", () => {
  it("TC-API-ADM-CNT-012-102 (a) two different keys with the same precondition are one 200 and one 409; the row holds the winner and one COMMITTED Audit Event and one record exist", async () => {
    await seedTarget();
    const barrier = await installRoleClaimBarrier(admin, "API-ADM-CNT-012");
    let settled: [Response, Response];
    try {
      await barrier.hold();
      const app = appFor();
      const first = app.update(
        TARGET,
        { title: "synthetic-winner-a", expected_updated_at: SEEDED_WIRE },
        KEY,
      );
      const second = app.update(
        TARGET,
        { title: "synthetic-winner-b", expected_updated_at: SEEDED_WIRE },
        OTHER_KEY,
      );
      await waitFor(async () => (await barrier.reached()) >= 2, "both claims");
      await barrier.release();
      settled = await Promise.all([first, second]);
    } finally {
      await barrier.remove();
    }
    expect(settled.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = settled[0].status === 200 ? "synthetic-winner-a" : "synthetic-winner-b";
    expect((await announcements())[0]?.title).toBe(winner);
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(await records()).toHaveLength(1);
  });

  it("TC-API-ADM-CNT-012-102 (b) two concurrent requests with the same key are two 200s with one change, one record and one Audit Event", async () => {
    await seedTarget();
    const barrier = await installRoleClaimBarrier(admin, "API-ADM-CNT-012");
    const body = { title: "synthetic-once", expected_updated_at: SEEDED_WIRE };
    let settled: Response[];
    try {
      await barrier.hold();
      const app = appFor();
      const first = app.update(TARGET, body);
      await waitFor(async () => (await barrier.reached()) >= 1, "the first claim");
      const second = app.update(TARGET, body);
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
    expect(await audits()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
  });
});

describe("TC-API-ADM-CNT-012-103 updated_at moves past its previous millisecond even when the transaction time does not (DB-TIM-004, SPEC-110 §46.1 の3)", () => {
  it("TC-API-ADM-CNT-012-103 with the stored instant ahead of the clock, two updates advance it by one millisecond each and the older precondition is then 409", async () => {
    await seedTarget({ updatedAt: "2099-01-01T00:00:00.123456Z" });
    const at = () => readUpdatedAtMicros(admin, "app.announcements", TARGET);
    const first = await dataOf(
      await appFor().update(
        TARGET,
        { title: "synthetic-v1", expected_updated_at: "2099-01-01T00:00:00.123Z" },
        `${KEY}-1`,
      ),
      200,
    );
    expect(first.updated_at).toBe("2099-01-01T00:00:00.124Z");
    expect(await at()).toBe("2099-01-01T00:00:00.124000Z");
    const second = await dataOf(
      await appFor().update(
        TARGET,
        { title: "synthetic-v2", expected_updated_at: "2099-01-01T00:00:00.124Z" },
        `${KEY}-2`,
      ),
      200,
    );
    expect(second.updated_at).toBe("2099-01-01T00:00:00.125Z");
    await expectError(
      await appFor().update(
        TARGET,
        { title: "synthetic-v3", expected_updated_at: "2099-01-01T00:00:00.124Z" },
        `${KEY}-3`,
      ),
      409,
      "STATE_CONFLICT",
      "stale",
    );
    expect(await at()).toBe("2099-01-01T00:00:00.125000Z");
    expect((await announcements())[0]?.title).toBe("synthetic-v2");
  });
});

describe("TC-API-ADM-CNT-012-104 a PATCH whose values are all the current ones is a NOOP, else only the changed fields are recorded; a NOOP whose Audit fails leaves no record (API-ADM-CNT-012, API-IDM-004, OBS-AUD-006, OBS-AUD-007)", () => {
  it("TC-API-ADM-CNT-012-104 (a) the same values, or values that differ only by surrounding spaces, are 200 with the current detail; the row and updated_at do not change to the microsecond; one record and one NOOP Audit Event with no changed field", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const before = await announcements();
    const app = appFor();
    const data = await dataOf(
      await app.update(TARGET, {
        title: `  ${OLD_TITLE} `,
        body: `\n${OLD_BODY}\n`,
        expected_updated_at: SEEDED_WIRE,
      }),
      200,
    );
    expect(data).toMatchObject({ title: OLD_TITLE, body: OLD_BODY, updated_at: SEEDED_WIRE });
    expect(await announcements()).toEqual(before);
    expect(await readUpdatedAtMicros(admin, "app.announcements", TARGET)).toBe(SEEDED_AT);
    expect(await records()).toHaveLength(1);
    expect((await records())[0]).toMatchObject({
      operation_id: "API-ADM-CNT-012",
      refs: [TARGET],
    });
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      audit_result: "NOOP",
      operation_id: "API-ADM-CNT-012",
      target_ref: TARGET,
      target_type: "PUBLIC_CONTENT",
      before_state: "PUBLISHED",
      after_state: "PUBLISHED",
      changed_fields: [],
      safe_change_summary: {},
    });
    noValueIn(events, [OLD_TITLE, "synthetic-old-body"]);
  });

  it.each([
    ["body only differs", { title: OLD_TITLE, body: "synthetic-changed-body" }, ["body"]],
    [
      "both differ",
      { title: "synthetic-changed-title", body: "synthetic-changed-body" },
      ["body", "title"],
    ],
    ["title only given", { title: "synthetic-changed-title" }, ["title"]],
  ] as const)(
    "TC-API-ADM-CNT-012-104 (b)(c) %s: updated_at moves and changed_fields is the changed names only",
    async (_label, changes, expected) => {
      await seedTarget();
      await dataOf(
        await appFor().update(TARGET, { ...changes, expected_updated_at: SEEDED_WIRE }),
        200,
      );
      expect(await readUpdatedAtMicros(admin, "app.announcements", TARGET)).not.toBe(SEEDED_AT);
      const events = await audits();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        audit_result: "COMMITTED",
        before_state: "DRAFT",
        after_state: "DRAFT",
      });
      expect(changedFields(events[0])).toEqual([...expected]);
      noValueIn(events, ["synthetic-changed-title", "synthetic-changed-body", OLD_TITLE]);
    },
  );

  const noopBody = { title: OLD_TITLE, expected_updated_at: SEEDED_WIRE };
  describe("TC-API-ADM-CNT-012-104 (d) the Audit of a NOOP that cannot be written", () => {
    auditFailureCases("TC-API-ADM-CNT-012-104 (d) NOOP", {
      operationId: "API-ADM-CNT-012",
      seed: async () => {
        await seedTarget();
      },
      call: (repo) => repo.updateAnnouncement(updateInput({ title: OLD_TITLE })),
      http: (app) => app.update(TARGET, noopBody),
      successStatus: 200,
      expectCommitted: async (seeded) => {
        const [event] = await audits();
        expect(event).toMatchObject({
          audit_result: "NOOP",
          operation_id: "API-ADM-CNT-012",
          target_ref: TARGET,
          changed_fields: [],
        });
        expect(await announcements()).toEqual(seeded);
        expect(await readUpdatedAtMicros(admin, "app.announcements", TARGET)).toBe(SEEDED_AT);
      },
    });
  });
  describe("TC-API-ADM-CNT-012-104 (d) the Audit of an update that cannot be written", () => {
    auditFailureCases("TC-API-ADM-CNT-012-104 (d) update", {
      operationId: "API-ADM-CNT-012",
      seed: async () => {
        await seedTarget();
      },
      call: (repo) => repo.updateAnnouncement(updateInput({ title: "synthetic-changed-title" })),
      http: (app) =>
        app.update(TARGET, {
          title: "synthetic-changed-title",
          expected_updated_at: SEEDED_WIRE,
        }),
      successStatus: 200,
      expectCommitted: async (seeded) => {
        const [event] = await audits();
        expect(event).toMatchObject({
          audit_result: "COMMITTED",
          operation_id: "API-ADM-CNT-012",
          target_ref: TARGET,
        });
        expect(changedFields(event)).toEqual(["title"]);
        const rows = await announcements();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ title: "synthetic-changed-title", body: seeded[0]?.body });
        expect(await readUpdatedAtMicros(admin, "app.announcements", TARGET)).not.toBe(SEEDED_AT);
      },
    });
  });
});

describe("TC-API-ADM-CNT-012-105 an update of a row the response schema refuses is stored_value_invalid and writes nothing; the check is made after the write and before the commit (API-ADM-READ-004, UCR-110-031)", () => {
  it.each(INVALID_SQL)(
    "TC-API-ADM-CNT-012-105 %s: an update and a NOOP are both 500 with no change, record or Audit Event; restored, the same key is a first request",
    async (label, sql) => {
      await seedTarget();
      await makeInvalid(TARGET, sql);
      const before = await world();
      for (const [kind, body] of [
        ["update", { title: "synthetic-changed", expected_updated_at: SEEDED_WIRE }],
        ["NOOP", { title: OLD_TITLE, expected_updated_at: SEEDED_WIRE }],
      ] as const) {
        await expectError(
          await appFor().update(TARGET, body, `${KEY}-${kind}`),
          500,
          "INTERNAL_ERROR",
          `${label} ${kind}`,
        );
        expect(await world(), `${label} ${kind}`).toEqual(before);
      }
      await admin.query("UPDATE app.announcements SET state = 'DRAFT', published_at = NULL");
      const data = await dataOf(
        await appFor().update(
          TARGET,
          { title: "synthetic-changed", expected_updated_at: SEEDED_WIRE },
          `${KEY}-update`,
        ),
        200,
      );
      expect(data.title).toBe("synthetic-changed");
      expect(await records()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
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
    "TC-API-ADM-CNT-012-105 (e) %s: no expected_updated_at can match, and the PATCH is 500, not 409, with no change, record or Audit Event",
    async (label, sql) => {
      await seedTarget();
      await makeInvalid(TARGET, sql);
      const before = await world();
      for (const [index, expected] of [SEEDED_WIRE, "9999-12-31T23:59:59.999Z"].entries()) {
        await expectError(
          await appFor().update(
            TARGET,
            { title: "synthetic-changed", expected_updated_at: expected },
            `${KEY}-e${index}`,
          ),
          500,
          "INTERNAL_ERROR",
          `${label} ${expected}`,
        );
        expect(await world(), `${label} ${expected}`).toEqual(before);
      }
    },
  );

  it("TC-API-ADM-CNT-012-105 (d) the check sees the updated row (updated_at already advanced) and its false answer rolls the update back", async () => {
    await seedTarget();
    const before = await world();
    const seen: AnnouncementRowLike[] = [];
    expect(
      await repository().updateAnnouncement(
        updateInput(
          { title: "synthetic-changed" },
          {
            acceptsDetail: (detail) => {
              seen.push(detail);
              return false;
            },
          },
        ),
      ),
    ).toEqual({ status: "stored_value_invalid" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ announcementRef: TARGET, title: "synthetic-changed" });
    expect((seen[0] as AnnouncementRowLike).updatedAt > SEEDED_WIRE).toBe(true);
    expect(await world()).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-012-106 an Operation that names its row does not judge the number of Events, nor does the replay of a create (API-ADM-READ-004 の2)", () => {
  it("TC-API-ADM-CNT-012-106 with two Events an update succeeds and a create is 500; a create made with one Event replays 200 after a second Event appears, adding nothing", async () => {
    const eventId = await oneEvent();
    const createBody = { title: "synthetic-title", body: "synthetic-body" };
    const created = await dataOf(await appFor().create(createBody), 201);
    await insertEvent(admin, { ref: OTHER_EVENT_REF });
    const before = await world();
    expect(await dataOf(await appFor().create(createBody), 200)).toEqual(created);
    expect(await world()).toEqual(before);
    await seedTarget({ eventId });
    await dataOf(
      await appFor().update(
        TARGET,
        { title: "synthetic-changed", expected_updated_at: SEEDED_WIRE },
        OTHER_KEY,
      ),
      200,
    );
    await expectError(
      await appFor().create(createBody, `${KEY}-second`),
      500,
      "INTERNAL_ERROR",
      "create with two Events",
    );
  });
});

describe("TC-API-ADM-CNT-012-107 a stored value that breaks only the write rules can be repaired by a PATCH (API-ADM-READ-004, API-ADM-CNT-012)", () => {
  it.each([
    [
      "201 code points title",
      { title: "a".repeat(201) },
      { title: "synthetic-repaired" },
      ["title"],
    ],
    ["empty title", { title: "" }, { title: "synthetic-repaired" }, ["title"]],
    [
      "control characters in the body",
      { body: "line\r\n\tx\u0001" },
      { body: "synthetic-repaired" },
      ["body"],
    ],
    ["padded title", { title: "  synthetic-padded  " }, { title: "synthetic-padded" }, ["title"]],
  ] as const)(
    "TC-API-ADM-CNT-012-107 %s: 200, the value is repaired, updated_at advances and the Audit Event names the changed field only",
    async (_label, stored, changes, expected) => {
      await seedTarget(stored);
      const data = await dataOf(
        await appFor().update(TARGET, { ...changes, expected_updated_at: SEEDED_WIRE }),
        200,
      );
      expect(data).toMatchObject(changes);
      expect((data.updated_at as string) > SEEDED_WIRE).toBe(true);
      expect((await announcements())[0]).toMatchObject(changes);
      const events = await audits();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ audit_result: "COMMITTED" });
      expect(changedFields(events[0])).toEqual([...expected]);
    },
  );
});

describe("TC-API-ADM-CNT-012-201 markup is stored as sent and no Audit Event or log holds a title or a body (SEC-WEB-017, SEC-WEB-018, OBS-AUD-006)", () => {
  it("TC-API-ADM-CNT-012-201 <script>, <img onerror> and a Markdown link are stored unchanged by a create and an update and returned as strings", async () => {
    await oneEvent();
    const title = "<b>synthetic-markup-title</b>";
    const body =
      '<script>alert("synthetic")</script>\n<img src=x onerror=alert(1)>\n[link](https://example.com/a)';
    const app = appFor();
    const created = await dataOf(await app.create({ title, body }), 201);
    expect(created).toMatchObject({ title, body });
    expect((await announcements())[0]).toMatchObject({ title, body });
    const updated = await dataOf(
      await app.update(
        created.announcement_ref as string,
        { body: `${body}\n<i>more</i>`, expected_updated_at: created.updated_at },
        OTHER_KEY,
      ),
      200,
    );
    expect(updated.body).toBe(`${body}\n<i>more</i>`);
    expect((await announcements())[0]?.body).toBe(`${body}\n<i>more</i>`);
    const markers = ["synthetic-markup-title", "onerror", "<script>", "<i>more</i>"];
    noValueIn(await audits(), markers, "audit");
    noValueIn(await records(), markers, "records");
    noValueIn(app.records, markers, "log");
  });
});

describe("TC-API-ADM-CNT-012-202 a PATCH or POST that carries a server field changes nothing (SEC-API-012)", () => {
  it("TC-API-ADM-CNT-012-202 state, published_at and event_id are 400; the row, the records and the Audit Events stay as they were", async () => {
    await seedTarget();
    const before = await world();
    for (const [field, value] of [
      ["state", "PUBLISHED"],
      ["published_at", "2026-12-02T00:00:00.000Z"],
      ["event_id", "1"],
    ] as const) {
      await expectError(
        await appFor().update(TARGET, {
          title: "synthetic-changed",
          expected_updated_at: SEEDED_WIRE,
          [field]: value,
        }),
        400,
        "VALIDATION_FAILED",
        field,
      );
      await expectError(
        await appFor().create({ title: "synthetic-title", body: "synthetic-body", [field]: value }),
        400,
        "VALIDATION_FAILED",
        `create ${field}`,
      );
    }
    expect(await world()).toEqual(before);
  });
});
