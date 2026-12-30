// PR-L2-5b-2 C1 (TC-API-ADM-CNT-005-101 .. 105, TC-API-ADM-CNT-006-101 .. 107 and the database half of 006-201 / 202, G3 / G4
// on a real PostgreSQL 17): API-ADM-CNT-005 (POST /api/v1/admin/faqs) and API-ADM-CNT-006 (PATCH .../{faq_ref}), SPEC-110 §46,
// §46.1, §18.1, §41 API-ADM-READ-004, SPEC-100 §13.2, DB-TIM-002 / 004, DB-STA-002, SPEC-160 §36.1, §37, §42: createApp with the
// FAQ repository on the app_api_runtime role (verified TLS), the in-memory rate limit and a stub Administrator Principal whose
// Business Profile is a real row, plus the repository itself where the outcome is not visible over HTTP. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the
// repository functions and the routes exist, so each case fails until the implementation.
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { adminFaqDetailSchema } from "../../packages/api-contract/src/index.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  DETAIL_KEYS,
  type FaqChangesLike,
  type FaqCreateInputLike,
  type FaqCreateResultLike,
  type FaqDetailRecord,
  type FaqState,
  type FaqUpdateInputLike,
  type FaqUpdateResultLike,
  KEY,
  OTHER_KEY,
  ref,
} from "../harness/api/faq-rig.ts";
import { auditWriteFailures } from "../harness/api/role-assignment-rig.ts";
import {
  failingConnectPool,
  hangingConnectPool,
  installAnnouncementInsertDelay,
  installAnnouncementStatementFault,
  rowOrIndexLockWaiters,
} from "../harness/db/announcement-faults.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  ADMIN_PROFILE,
  EVENT_REF,
  type FaqAdminDatabase,
  faqMutationApp,
  openFaqAdminDatabase,
  SECOND_EVENT_REF,
  seedAdminProfile,
} from "../harness/db/faq-admin.ts";
import { insertEvent, insertFaq, resetPublicContent } from "../harness/db/public-content-rows.ts";
import { installRoleClaimBarrier } from "../harness/db/role-assignment-faults.ts";
import { readUpdatedAtMicros, setUpdatedAtMicros } from "../harness/db/updated-at.ts";

vi.setConfig({ testTimeout: 60000 });

const TARGET = ref(0xa01);
const SEEDED_AT = "2026-11-10T00:00:00.456999Z";
const SEEDED_WIRE = "2026-11-10T00:00:00.456Z";
const OLD_QUESTION = "synthetic-old-question";
const OLD_ANSWER = "synthetic-old-answer\nline two";
const OLD_SORT = 5;

let db: FaqAdminDatabase;
let admin: Client;
let runtimeUrl: URL;

beforeAll(async () => {
  db = await openFaqAdminDatabase();
  admin = db.admin;
  runtimeUrl = new URL(db.url);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
  await seedAdminProfile(admin);
});

type Repository = {
  create(input: FaqCreateInputLike): Promise<FaqCreateResultLike>;
  update(input: FaqUpdateInputLike): Promise<FaqUpdateResultLike>;
};

/** createFaqItemRepository(pool), with the functions of PR-L2-5b-2 checked by name. */
function repositoryOn(pool: Pool): Repository {
  const repository = dbPackage.createFaqItemRepository(pool) as unknown as Repository;
  for (const name of ["create", "update"] as const)
    if (typeof repository[name] !== "function")
      throw new Error(`the FAQ repository has no ${name} yet`);
  return repository;
}
const repository = () => repositoryOn(db.runtime.pool);
const appFor = (pool: Pool = db.runtime.pool) => faqMutationApp(pool, db.runtime.pool);

const ACCEPT = () => true;
/** The check the service hands the repository: the response schema of API-ADM-CNT-004. */
const SCHEMA_ACCEPTS = (detail: FaqDetailRecord): boolean =>
  adminFaqDetailSchema.safeParse(detail).success;
const claimOf = (
  operationId: "API-ADM-CNT-005" | "API-ADM-CNT-006",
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
const CREATED = { question: "synthetic-created-question", answer: "synthetic-created-answer" };
const createInput = (overrides: Partial<FaqCreateInputLike> = {}): FaqCreateInputLike => {
  const question = overrides.question ?? CREATED.question;
  const answer = overrides.answer ?? CREATED.answer;
  return {
    claim: claimOf("API-ADM-CNT-005", KEY, {}, { question, answer }),
    actorProfileRef: ADMIN_PROFILE,
    question,
    answer,
    audit: auditContext(),
    acceptsDetail: ACCEPT,
    ...overrides,
  };
};
const updateInput = (
  changes: FaqChangesLike,
  options: {
    key?: string;
    expected?: string;
    faqRef?: string;
    acceptsDetail?: FaqUpdateInputLike["acceptsDetail"];
  } = {},
): FaqUpdateInputLike => {
  const { key = KEY, expected = SEEDED_WIRE, faqRef = TARGET } = options;
  return {
    claim: claimOf(
      "API-ADM-CNT-006",
      key,
      { faq_ref: faqRef },
      { ...changes, expected_updated_at: expected },
    ),
    actorProfileRef: ADMIN_PROFILE,
    faqRef,
    changes,
    expectedUpdatedAt: expected,
    audit: auditContext(),
    acceptsDetail: options.acceptsDetail ?? ACCEPT,
  };
};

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

interface StoredFaq {
  public_ref: string;
  event_id: string;
  question: string;
  answer: string;
  state: FaqState;
  sort_order: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}
const faqs = async (): Promise<StoredFaq[]> =>
  (
    await admin.query(
      `SELECT public_ref::text AS public_ref, event_id::text AS event_id, question, answer, state, sort_order,
              published_at::text AS published_at, created_at::text AS created_at, updated_at::text AS updated_at
         FROM app.faq_items ORDER BY id`,
    )
  ).rows as StoredFaq[];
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
  rows: await faqs(),
  audits: await audits(),
  records: await records(),
});
const EMPTY = { rows: [], audits: [], records: [] };

const oneEvent = (): Promise<string> => insertEvent(admin, { ref: EVENT_REF });

async function seedTarget(
  seed: {
    state?: FaqState;
    question?: string;
    answer?: string;
    sortOrder?: number;
    updatedAt?: string;
    eventId?: string;
  } = {},
): Promise<string> {
  const state = seed.state ?? "DRAFT";
  const eventId = seed.eventId ?? (await oneEvent());
  await insertFaq(admin, eventId, {
    ref: TARGET,
    state,
    sortOrder: seed.sortOrder ?? OLD_SORT,
    question: seed.question ?? OLD_QUESTION,
    answer: seed.answer ?? OLD_ANSWER,
  });
  if (state !== "DRAFT")
    await admin.query(
      "UPDATE app.faq_items SET published_at = '2026-11-05T00:00:00.250999Z' WHERE public_ref = $1::uuid",
      [TARGET],
    );
  await setUpdatedAtMicros(admin, "app.faq_items", TARGET, seed.updatedAt ?? SEEDED_AT);
  return eventId;
}

const createdAudit = (targetRef: unknown): Record<string, unknown> => ({
  audit_event_type: "PRIVILEGED_OPERATION",
  actor_type: "ADMINISTRATOR",
  actor_ref: ADMIN_PROFILE,
  effective_role: "ADMINISTRATOR",
  capability: "public_content.manage",
  operation_id: "API-ADM-CNT-005",
  target_type: "PUBLIC_CONTENT",
  target_ref: targetRef,
  precondition_result: "PASSED",
  audit_result: "COMMITTED",
  before_state: null,
  after_state: "DRAFT",
  changed_fields: ["question", "answer"],
  safe_change_summary: {},
});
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
  ["negative sort_order", "sort_order = -1"],
];
const makeInvalid = async (faqRef: string, sql: string) => {
  const result = await admin.query(`UPDATE app.faq_items SET ${sql} WHERE public_ref = $1::uuid`, [
    faqRef,
  ]);
  expect(result.rowCount).toBe(1);
};

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${label}`);
}

describe("TC-API-ADM-CNT-005-101 a create inserts one DRAFT FAQ with one replay record and one COMMITTED Audit Event in one transaction (API-ADM-CNT-005, API-IDM-004, API-IDM-005, API-IDM-006, SPEC-110 §46.1 items 8 and 10, OBS-AUD-007, DB-TIM-002)", () => {
  const BODY = {
    question: "  synthetic-new-question  ",
    answer: "\nsynthetic-new-answer\nsecond\n",
  };
  const TRIMMED = {
    question: "synthetic-new-question",
    answer: "synthetic-new-answer\nsecond",
  };

  it("TC-API-ADM-CNT-005-101 (a) 201 with the seven-key DRAFT detail; the one row of the single Event, the record and the Audit Event agree, the values are trimmed and no column of the Audit Event holds them", async () => {
    const eventId = await oneEvent();
    const app = appFor();
    const data = await dataOf(await app.create(BODY, KEY), 201);
    expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
    expect(data).toMatchObject({ ...TRIMMED, state: "DRAFT", sort_order: 0, published_at: null });
    const rows = await faqs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      public_ref: data.faq_ref,
      event_id: eventId,
      ...TRIMMED,
      state: "DRAFT",
      sort_order: 0,
      published_at: null,
    });
    expect(rows[0]?.updated_at).toBe(rows[0]?.created_at);
    expect(data.updated_at).toBe(
      new Date(
        (await readUpdatedAtMicros(admin, "app.faq_items", data.faq_ref as string)).replace(
          /\d{3}Z$/,
          "Z",
        ),
      ).toISOString(),
    );
    expect(await records()).toEqual([
      { operation_id: "API-ADM-CNT-005", refs: [data.faq_ref], result_ref_type: "FAQ_ITEM" },
    ]);
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject(createdAudit(data.faq_ref));
    expect(
      (
        await admin.query(
          `SELECT bool_and(a.occurred_at = f.created_at) AS same FROM app.audit_events a
             JOIN app.faq_items f ON f.public_ref::text = a.target_ref`,
        )
      ).rows[0].same,
    ).toBe(true);
    const markers = ["synthetic-new-question", "synthetic-new-answer", KEY];
    noValueIn(events, markers);
    noValueIn(app.records, markers);
    expect(auditWriteFailures(app.records)).toEqual([]);
  });

  it("TC-API-ADM-CNT-005-101 (b) the same key replays 200 with the current detail and adds nothing (the trimmed-equal body too); another body is 409 IDEMPOTENCY_KEY_REUSED with nothing written; another key makes a second FAQ", async () => {
    await oneEvent();
    const app = appFor();
    const first = await dataOf(await app.create(BODY, KEY), 201);
    const before = await world();
    for (const body of [BODY, TRIMMED]) {
      expect(await dataOf(await app.create(body, KEY), 200)).toEqual(first);
      expect(await world()).toEqual(before);
    }
    await expectError(
      await app.create({ ...BODY, question: "synthetic-other-question" }, KEY),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "reused",
    );
    expect(await world()).toEqual(before);
    await admin.query("UPDATE app.faq_items SET state = 'ARCHIVED'");
    expect(await dataOf(await app.create(BODY, KEY), 200)).toMatchObject({ state: "ARCHIVED" });
    expect(await records()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    await dataOf(await app.create(BODY, OTHER_KEY), 201);
    expect(await faqs()).toHaveLength(2);
    expect(await records()).toHaveLength(2);
    expect(await audits()).toHaveLength(2);
  });

  it("TC-API-ADM-CNT-005-101 (c) two concurrent creates with the same key are one 201 and one 200 with one row, one record and one Audit Event", async () => {
    await oneEvent();
    const barrier = await installRoleClaimBarrier(admin, "API-ADM-CNT-005");
    let settled: Response[];
    try {
      await barrier.hold();
      const app = appFor();
      const first = app.create(BODY, KEY);
      await waitFor(async () => (await barrier.reached()) >= 1, "the first claim");
      const second = app.create(BODY, KEY);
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
    expect(await faqs()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });
});

/** The Audit failure and unknown-outcome cases of one Operation (the form of TC-API-ADM-CNT-011-102). */
interface Subject {
  readonly operationId: "API-ADM-CNT-005" | "API-ADM-CNT-006";
  seed(): Promise<void>;
  call(repo: Repository): Promise<FaqCreateResultLike | FaqUpdateResultLike>;
  http(app: ReturnType<typeof appFor>): Promise<Response>;
  readonly successStatus: number;
  /** What the first committed request leaves; `seeded` are the rows before it. */
  expectCommitted(seeded: StoredFaq[]): Promise<void>;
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
    const flaky = failingConnectPool(db.runtime.pool, 2);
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

  it(`${label} the transaction deadline reached while the Audit insert runs is audit_write_failed (temporary); nothing is written`, async () => {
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
    const hanging = hangingConnectPool(db.runtime.pool, 2);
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

  it(`${label} a write after the Audit Event that fails (P0001 on the record's UPDATE) throws and is not audit_write_failed; nothing is written and no Audit failure is logged`, async () => {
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

describe("TC-API-ADM-CNT-005-102 a create whose Audit Event cannot be written leaves nothing and reports audit_write_failed, and a lost COMMIT answer is commit_unknown (API-ADM-CNT-005, API-IDM-004, SPEC-160 §36.1, OBS-ALT-035, FP.AUDIT.INSERT_FAILURE, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  it("TC-API-ADM-CNT-005-102 the transaction deadline reached before the Audit insert starts (in the FAQ INSERT) is unavailable, not audit_write_failed", async () => {
    await oneEvent();
    const before = await world();
    const delays: { remove(): Promise<void> }[] = [];
    try {
      delays.push(await installAnnouncementInsertDelay(admin, "app.idempotency_records", 4.5));
      delays.push(await installAnnouncementInsertDelay(admin, "app.faq_items", 4.5));
      expect(await repository().create(createInput())).toEqual({ status: "unavailable" });
    } finally {
      for (const delay of delays.reverse()) await delay.remove();
    }
    expect(await world()).toEqual(before);
  }, 30_000);

  auditFailureCases("TC-API-ADM-CNT-005-102", {
    operationId: "API-ADM-CNT-005",
    seed: async () => {
      await oneEvent();
    },
    call: (repo) => repo.create(createInput()),
    http: (app) => app.create(CREATED, KEY),
    successStatus: 201,
    expectCommitted: async () => {
      const rows = await faqs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ...CREATED, state: "DRAFT", sort_order: 0 });
      expect((await audits())[0]).toMatchObject(createdAudit(rows[0]?.public_ref));
    },
  });
});

describe("TC-API-ADM-CNT-005-103 a create needs exactly one Event: none is 409 STATE_CONFLICT, two are 500, and nothing is written (API-ADM-CNT-005, SPEC-110 §46.1 item 8)", () => {
  it("TC-API-ADM-CNT-005-103 with no Event: state_conflict and 409; with two: internal and 500; no row, record or Audit Event either way", async () => {
    expect(await repository().create(createInput())).toEqual({ status: "state_conflict" });
    await expectError(await appFor().create(CREATED, KEY), 409, "STATE_CONFLICT", "none");
    expect(await world()).toEqual(EMPTY);
    await oneEvent();
    await insertEvent(admin, { ref: SECOND_EVENT_REF });
    expect(await repository().create(createInput())).toEqual({ status: "internal" });
    await expectError(await appFor().create(CREATED, KEY), 500, "INTERNAL_ERROR", "two");
    expect(await world()).toEqual(EMPTY);
  });
});

describe("TC-API-ADM-CNT-005-104 a create whose detail is refused, or whose check throws, leaves nothing, not even the claim (API-ADM-CNT-005, API-ADM-READ-004, INV-010-10)", () => {
  it("TC-API-ADM-CNT-005-104 acceptsDetail false is stored_value_invalid with no row, record or Audit Event, and the same key is then a first request; a throwing check throws and leaves nothing", async () => {
    await oneEvent();
    expect(await repository().create(createInput({ acceptsDetail: () => false }))).toEqual({
      status: "stored_value_invalid",
    });
    expect(await world()).toEqual(EMPTY);
    const failure = new Error("synthetic acceptsDetail failure");
    await expect(
      repository().create(
        createInput({
          acceptsDetail: () => {
            throw failure;
          },
        }),
      ),
    ).rejects.toBe(failure);
    expect(await world()).toEqual(EMPTY);
    const created = await repository().create(createInput());
    expect(created.status).toBe("created");
    expect(await faqs()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });
});

describe("TC-API-ADM-CNT-005-105 a replay of a create whose row no longer fits the response schema is 500 and writes nothing (API-ADM-CNT-005, API-ADM-READ-004, API-IDM-004)", () => {
  it.each(INVALID_SQL)(
    "TC-API-ADM-CNT-005-105 %s: the replay is stored_value_invalid and 500; the record is unchanged, no Audit Event is added and the row stays",
    async (label, sql) => {
      await oneEvent();
      const input = createInput();
      const created = await repository().create(input);
      expect(created.status).toBe("created");
      const faqRef = (created as { faq: FaqDetailRecord }).faq.faq_ref;
      await makeInvalid(faqRef, sql);
      const before = await world();
      expect(await repository().create({ ...input, acceptsDetail: SCHEMA_ACCEPTS })).toEqual({
        status: "stored_value_invalid",
      });
      await expectError(await appFor().create(CREATED, KEY), 500, "INTERNAL_ERROR", label);
      expect(await world()).toEqual(before);
    },
  );
});

describe("TC-API-ADM-CNT-006-101 the order of judgement: 404, ARCHIVED, expected_updated_at, NOOP, update; a refusal changes nothing (API-ADM-CNT-006, SPEC-110 §46.1 items 3 and 4, DB-TIM-004)", () => {
  const WRONG = "2026-11-10T00:00:00.457Z";

  it("TC-API-ADM-CNT-006-101 (a) an unknown reference is 404 even with a stale precondition; a mismatch and year 0000 are 409 even with unchanged values; an ARCHIVED row is 409 even with a matching precondition", async () => {
    await seedTarget();
    let before = await world();
    await expectError(
      await appFor().update(ref(0xaff), { question: "x", expected_updated_at: WRONG }, KEY),
      404,
      "RESOURCE_NOT_FOUND",
      "unknown",
    );
    expect(
      await repository().update(updateInput({ question: "x" }, { faqRef: ref(0xaff) })),
    ).toEqual({ status: "not_found" });
    expect(await world()).toEqual(before);
    for (const [label, body] of [
      ["mismatch", { question: "synthetic-new", expected_updated_at: WRONG }],
      ["mismatch, same values", { question: OLD_QUESTION, expected_updated_at: WRONG }],
      ["year 0000", { question: "synthetic-new", expected_updated_at: "0000-01-01T00:00:00.000Z" }],
    ] as const) {
      await expectError(await appFor().update(TARGET, body, KEY), 409, "STATE_CONFLICT", label);
      expect(await world(), label).toEqual(before);
    }
    await resetPublicContent(admin);
    await seedTarget({ state: "ARCHIVED" });
    before = await world();
    for (const question of ["synthetic-new", OLD_QUESTION]) {
      await expectError(
        await appFor().update(TARGET, { question, expected_updated_at: SEEDED_WIRE }, KEY),
        409,
        "STATE_CONFLICT",
        `archived ${question}`,
      );
      expect(await world()).toEqual(before);
    }
    expect(await repository().update(updateInput({ question: "x" }))).toEqual({
      status: "state_conflict",
    });
  });

  it("TC-API-ADM-CNT-006-101 (b) the same values are a 200 NOOP and a different value is a 200 update that keeps state and published_at; a PUBLISHED row is editable", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const before = await faqs();
    const noop = await dataOf(
      await appFor().update(
        TARGET,
        { question: OLD_QUESTION, expected_updated_at: SEEDED_WIRE },
        KEY,
      ),
      200,
    );
    expect(noop.updated_at).toBe(SEEDED_WIRE);
    expect(await faqs()).toEqual(before);
    const data = await dataOf(
      await appFor().update(
        TARGET,
        { question: "synthetic-new", expected_updated_at: SEEDED_WIRE },
        OTHER_KEY,
      ),
      200,
    );
    expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
    expect(data).toMatchObject({
      question: "synthetic-new",
      answer: OLD_ANSWER,
      sort_order: OLD_SORT,
      state: "PUBLISHED",
      published_at: "2026-11-05T00:00:00.250Z",
    });
    expect((await faqs())[0]).toMatchObject({
      state: "PUBLISHED",
      published_at: before[0]?.published_at,
    });
  });

  it("TC-API-ADM-CNT-006-101 (c) a replay of the same key after a success is 200 with the current detail although updated_at moved and the row was archived, and writes nothing; the same key with another body is 409 IDEMPOTENCY_KEY_REUSED", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const app = appFor();
    const request = { question: "synthetic-new", expected_updated_at: SEEDED_WIRE };
    await dataOf(await app.update(TARGET, request, KEY), 200);
    await admin.query("UPDATE app.faq_items SET state = 'ARCHIVED'");
    const before = await world();
    const replay = await dataOf(await app.update(TARGET, request, KEY), 200);
    expect(replay).toMatchObject({ question: "synthetic-new", state: "ARCHIVED" });
    expect(await world()).toEqual(before);
    await expectError(
      await app.update(TARGET, { ...request, question: "synthetic-other" }, KEY),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "reused",
    );
    expect(await world()).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-006-102 concurrent updates with the same precondition are serialized on the row (API-ADM-CNT-006, SPEC-110 §46.1 item 4, DB-STA-002)", () => {
  it("TC-API-ADM-CNT-006-102 both wait for the row lock; one is 200 and the other 409; the row holds the winner with one COMMITTED Audit Event and one record", async () => {
    await seedTarget();
    // A separate connection holds the row, so that both requests are shown to wait on it; the administrator connection reads
    // pg_stat_activity outside a transaction.
    const holder = new Client({ connectionString: db.url });
    await holder.connect();
    let settled: [Response, Response];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.faq_items WHERE public_ref = $1::uuid FOR UPDATE", [
        TARGET,
      ]);
      const app = appFor();
      const first = app.update(
        TARGET,
        { question: "synthetic-winner-a", expected_updated_at: SEEDED_WIRE },
        KEY,
      );
      const second = app.update(
        TARGET,
        { question: "synthetic-winner-b", expected_updated_at: SEEDED_WIRE },
        OTHER_KEY,
      );
      await waitFor(async () => (await rowOrIndexLockWaiters(admin)) >= 2, "both wait on the row");
      await holder.query("COMMIT");
      settled = await Promise.all([first, second]);
    } finally {
      await holder.end();
    }
    expect(settled.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = settled[0].status === 200 ? "synthetic-winner-a" : "synthetic-winner-b";
    expect((await faqs())[0]?.question).toBe(winner);
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(await records()).toHaveLength(1);
  });
});

describe("TC-API-ADM-CNT-006-103 updated_at is the later of the transaction time and the previous millisecond plus one (API-ADM-CNT-006, DB-TIM-004)", () => {
  const at = () => readUpdatedAtMicros(admin, "app.faq_items", TARGET);

  it("TC-API-ADM-CNT-006-103 (a) with a past value updated_at is the transaction time, the time of the Audit Event; the response is that value truncated to the millisecond", async () => {
    await seedTarget();
    const data = await dataOf(
      await appFor().update(TARGET, { sort_order: 6, expected_updated_at: SEEDED_WIRE }, KEY),
      200,
    );
    expect(
      (
        await admin.query(
          `SELECT bool_and(a.occurred_at = f.updated_at) AS same FROM app.audit_events a
             JOIN app.faq_items f ON f.public_ref::text = a.target_ref`,
        )
      ).rows[0].same,
    ).toBe(true);
    expect(data.updated_at).toBe(new Date((await at()).replace(/\d{3}Z$/, "Z")).toISOString());
    expect((data.updated_at as string) > SEEDED_WIRE).toBe(true);
  });

  it("TC-API-ADM-CNT-006-103 (b) with the stored instant ahead of the clock, two updates advance it by one millisecond each and the older precondition is then 409", async () => {
    await seedTarget({ updatedAt: "2099-01-01T00:00:00.123456Z" });
    const first = await dataOf(
      await appFor().update(
        TARGET,
        { question: "synthetic-v1", expected_updated_at: "2099-01-01T00:00:00.123Z" },
        `${KEY}-1`,
      ),
      200,
    );
    expect(first.updated_at).toBe("2099-01-01T00:00:00.124Z");
    expect(await at()).toBe("2099-01-01T00:00:00.124000Z");
    const second = await dataOf(
      await appFor().update(
        TARGET,
        { question: "synthetic-v2", expected_updated_at: "2099-01-01T00:00:00.124Z" },
        `${KEY}-2`,
      ),
      200,
    );
    expect(second.updated_at).toBe("2099-01-01T00:00:00.125Z");
    await expectError(
      await appFor().update(
        TARGET,
        { question: "synthetic-v3", expected_updated_at: "2099-01-01T00:00:00.124Z" },
        `${KEY}-3`,
      ),
      409,
      "STATE_CONFLICT",
      "stale",
    );
    expect(await at()).toBe("2099-01-01T00:00:00.125000Z");
    expect((await faqs())[0]?.question).toBe("synthetic-v2");
  });
});

describe("TC-API-ADM-CNT-006-104 a PATCH whose values are all the current ones is a NOOP, else only the changed fields are recorded; a NOOP or update whose Audit fails leaves nothing (API-ADM-CNT-006, SPEC-110 §46.1 item 10, SPEC-160 §36.1)", () => {
  it("TC-API-ADM-CNT-006-104 (a) the same values, or values that differ only by surrounding spaces, are 200; the row does not change to the microsecond; one record and one NOOP Audit Event with no changed field", async () => {
    await seedTarget({ state: "PUBLISHED" });
    const before = await faqs();
    const data = await dataOf(
      await appFor().update(
        TARGET,
        {
          question: `  ${OLD_QUESTION} `,
          answer: `\n${OLD_ANSWER}\n`,
          sort_order: OLD_SORT,
          expected_updated_at: SEEDED_WIRE,
        },
        KEY,
      ),
      200,
    );
    expect(data).toMatchObject({
      question: OLD_QUESTION,
      answer: OLD_ANSWER,
      updated_at: SEEDED_WIRE,
    });
    expect(await faqs()).toEqual(before);
    expect(await readUpdatedAtMicros(admin, "app.faq_items", TARGET)).toBe(SEEDED_AT);
    expect(await records()).toEqual([
      { operation_id: "API-ADM-CNT-006", refs: [TARGET], result_ref_type: "FAQ_ITEM" },
    ]);
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      audit_result: "NOOP",
      operation_id: "API-ADM-CNT-006",
      target_ref: TARGET,
      target_type: "PUBLIC_CONTENT",
      before_state: "PUBLISHED",
      after_state: "PUBLISHED",
      changed_fields: [],
      safe_change_summary: {},
    });
    noValueIn(events, [OLD_QUESTION, "synthetic-old-answer"]);
  });

  it.each<[string, FaqChangesLike, string[]]>([
    ["question only", { question: "synthetic-changed-question" }, ["question"]],
    ["answer differs, question given", { question: OLD_QUESTION, answer: "x" }, ["answer"]],
    ["sort_order only", { sort_order: 9 }, ["sort_order"]],
    [
      "all three",
      { sort_order: 9, answer: "synthetic-changed-answer", question: "synthetic-changed-question" },
      ["question", "answer", "sort_order"],
    ],
  ])(
    "TC-API-ADM-CNT-006-104 (b) %s: updated_at moves and changed_fields is the changed names only, in the order question, answer, sort_order",
    async (_label, changes, expected) => {
      await seedTarget();
      await dataOf(
        await appFor().update(TARGET, { ...changes, expected_updated_at: SEEDED_WIRE }, KEY),
        200,
      );
      expect(await readUpdatedAtMicros(admin, "app.faq_items", TARGET)).not.toBe(SEEDED_AT);
      const events = await audits();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        audit_result: "COMMITTED",
        before_state: "DRAFT",
        after_state: "DRAFT",
        changed_fields: expected,
        safe_change_summary: {},
      });
      noValueIn(events, ["synthetic-changed-question", "synthetic-changed-answer", OLD_QUESTION]);
    },
  );

  describe("TC-API-ADM-CNT-006-104 (c) the Audit of a NOOP that cannot be written", () => {
    auditFailureCases("TC-API-ADM-CNT-006-104 (c) NOOP", {
      operationId: "API-ADM-CNT-006",
      seed: async () => {
        await seedTarget();
      },
      call: (repo) => repo.update(updateInput({ question: OLD_QUESTION })),
      http: (app) =>
        app.update(TARGET, { question: OLD_QUESTION, expected_updated_at: SEEDED_WIRE }, KEY),
      successStatus: 200,
      expectCommitted: async (seeded) => {
        expect((await audits())[0]).toMatchObject({
          audit_result: "NOOP",
          operation_id: "API-ADM-CNT-006",
          target_ref: TARGET,
          changed_fields: [],
        });
        expect(await faqs()).toEqual(seeded);
      },
    });
  });
  describe("TC-API-ADM-CNT-006-104 (d) the Audit of an update that cannot be written", () => {
    auditFailureCases("TC-API-ADM-CNT-006-104 (d) update", {
      operationId: "API-ADM-CNT-006",
      seed: async () => {
        await seedTarget();
      },
      call: (repo) => repo.update(updateInput({ question: "synthetic-changed-question" })),
      http: (app) =>
        app.update(
          TARGET,
          { question: "synthetic-changed-question", expected_updated_at: SEEDED_WIRE },
          KEY,
        ),
      successStatus: 200,
      expectCommitted: async (seeded) => {
        expect((await audits())[0]).toMatchObject({
          audit_result: "COMMITTED",
          operation_id: "API-ADM-CNT-006",
          target_ref: TARGET,
          changed_fields: ["question"],
        });
        const rows = await faqs();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          question: "synthetic-changed-question",
          answer: seeded[0]?.answer,
        });
      },
    });
  });
});

describe("TC-API-ADM-CNT-006-105 a PATCH of a row the response schema refuses is stored_value_invalid and writes nothing, never a 409 (API-ADM-CNT-006, API-ADM-READ-004, SPEC-160 §36.1, API-IDM-004)", () => {
  it.each(INVALID_SQL)(
    "TC-API-ADM-CNT-006-105 (a)(b) %s: an update and a NOOP are both 500 with no change, record or Audit Event; restored, the same key is a first request",
    async (label, sql) => {
      await seedTarget();
      await makeInvalid(TARGET, sql);
      const before = await world();
      for (const [kind, body] of [
        ["update", { question: "synthetic-changed", expected_updated_at: SEEDED_WIRE }],
        ["NOOP", { question: OLD_QUESTION, expected_updated_at: SEEDED_WIRE }],
      ] as const) {
        await expectError(
          await appFor().update(TARGET, body, `${KEY}-${kind}`),
          500,
          "INTERNAL_ERROR",
          `${label} ${kind}`,
        );
        expect(await world(), `${label} ${kind}`).toEqual(before);
      }
      await admin.query(
        `UPDATE app.faq_items SET state = 'DRAFT', published_at = NULL, sort_order = ${OLD_SORT}`,
      );
      const data = await dataOf(
        await appFor().update(
          TARGET,
          { question: "synthetic-changed", expected_updated_at: SEEDED_WIRE },
          `${KEY}-update`,
        ),
        200,
      );
      expect(data.question).toBe("synthetic-changed");
      expect(await records()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    },
  );

  it("TC-API-ADM-CNT-006-105 (d) acceptsDetail is called exactly once with the seven-key row of a success, a NOOP and a conflict; a false answer after the write rolls the update back", async () => {
    await seedTarget();
    const seen: FaqDetailRecord[] = [];
    const spy = (answer: boolean) => (detail: FaqDetailRecord) => {
      seen.push(detail);
      return answer;
    };
    const before = await world();
    expect(
      await repository().update(
        updateInput({ question: "synthetic-changed" }, { acceptsDetail: spy(false) }),
      ),
    ).toEqual({ status: "stored_value_invalid" });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual(DETAIL_KEYS);
    expect(seen[0]).toMatchObject({ faq_ref: TARGET, question: "synthetic-changed" });
    expect((seen[0] as FaqDetailRecord).updated_at > SEEDED_WIRE).toBe(true);
    expect(await world()).toEqual(before);

    for (const [label, changes, expected, status] of [
      ["conflict", { question: "x" }, "2026-11-10T00:00:00.457Z", "state_conflict"],
      ["NOOP", { question: OLD_QUESTION }, SEEDED_WIRE, "unchanged"],
      ["update", { question: "synthetic-changed" }, SEEDED_WIRE, "updated"],
    ] as const) {
      seen.length = 0;
      const result = await repository().update(
        updateInput(changes, { key: `${KEY}-${label}`, expected, acceptsDetail: spy(true) }),
      );
      expect(result.status, label).toBe(status);
      expect(seen, label).toHaveLength(1);
    }
  });

  it.each([
    ["updated_at infinity", "updated_at = 'infinity'::timestamptz"],
    ["updated_at year 10000", "updated_at = make_timestamptz(10000, 1, 1, 0, 0, 0, 'UTC')"],
    ["updated_at -infinity", "updated_at = '-infinity'::timestamptz"],
    [
      "ARCHIVED with updated_at infinity",
      "state = 'ARCHIVED', updated_at = 'infinity'::timestamptz",
    ],
    ["ARCHIVED with negative sort_order", "state = 'ARCHIVED', sort_order = -1"],
    [
      "ARCHIVED with published_at infinity",
      "state = 'ARCHIVED', published_at = 'infinity'::timestamptz",
    ],
  ])(
    "TC-API-ADM-CNT-006-105 (e) %s: the PATCH is 500, not 409, with a matching or a stale precondition, and nothing is written",
    async (label, sql) => {
      await seedTarget();
      await makeInvalid(TARGET, sql);
      const before = await world();
      for (const [index, expected] of [SEEDED_WIRE, "9999-12-31T23:59:59.999Z"].entries()) {
        await expectError(
          await appFor().update(
            TARGET,
            { question: "synthetic-changed", expected_updated_at: expected },
            `${KEY}-e${index}`,
          ),
          500,
          "INTERNAL_ERROR",
          `${label} ${expected}`,
        );
        expect(await world(), `${label} ${expected}`).toEqual(before);
      }
      expect(
        await repository().update(
          updateInput({ question: "synthetic-changed" }, { acceptsDetail: SCHEMA_ACCEPTS }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
      expect(await world()).toEqual(before);
    },
  );

  it("TC-API-ADM-CNT-006-105 (e) a DRAFT row the schema refuses with a stale precondition is 500; a row the schema accepts stays 409 when ARCHIVED or stale", async () => {
    const stale = { question: "x", expected_updated_at: "2026-11-10T00:00:00.457Z" };
    await seedTarget();
    await makeInvalid(TARGET, "sort_order = -1");
    let before = await world();
    await expectError(await appFor().update(TARGET, stale, KEY), 500, "INTERNAL_ERROR", "stale");
    expect(await world()).toEqual(before);
    await makeInvalid(TARGET, `sort_order = ${OLD_SORT}`);
    before = await world();
    await expectError(await appFor().update(TARGET, stale, KEY), 409, "STATE_CONFLICT", "stale");
    await makeInvalid(TARGET, "state = 'ARCHIVED'");
    await expectError(
      await appFor().update(TARGET, { question: "x", expected_updated_at: SEEDED_WIRE }, KEY),
      409,
      "STATE_CONFLICT",
      "archived",
    );
    expect(await audits()).toEqual([]);
    expect(await records()).toEqual([]);
  });
});

describe("TC-API-ADM-CNT-006-106 an Operation that names its row does not judge the number of Events, nor does the replay of a create (API-ADM-CNT-006, API-ADM-CNT-005, API-ADM-READ-004)", () => {
  it("TC-API-ADM-CNT-006-106 with two Events an update succeeds and a create is 500; a create made with one Event replays 200 after the second appears, adding nothing", async () => {
    const eventId = await oneEvent();
    const created = await dataOf(await appFor().create(CREATED, KEY), 201);
    await insertEvent(admin, { ref: SECOND_EVENT_REF });
    const before = await world();
    expect(await dataOf(await appFor().create(CREATED, KEY), 200)).toEqual(created);
    expect(await world()).toEqual(before);
    await seedTarget({ eventId });
    await dataOf(
      await appFor().update(
        TARGET,
        { question: "synthetic-changed", expected_updated_at: SEEDED_WIRE },
        OTHER_KEY,
      ),
      200,
    );
    await expectError(
      await appFor().create(CREATED, `${KEY}-second`),
      500,
      "INTERNAL_ERROR",
      "create with two Events",
    );
  });
});

describe("TC-API-ADM-CNT-006-107 a stored value a PATCH of that field corrects can be repaired (API-ADM-CNT-006, API-ADM-READ-004)", () => {
  it.each<[string, FaqChangesLike & { sortOrder?: number }, FaqChangesLike, string[]]>([
    [
      "201 code points question",
      { question: "a".repeat(201) },
      { question: "synthetic-repaired" },
      ["question"],
    ],
    ["empty question", { question: "" }, { question: "synthetic-repaired" }, ["question"]],
    [
      "control character in the question",
      { question: "a\u0001b" },
      { question: "synthetic-repaired" },
      ["question"],
    ],
    [
      "control characters in the answer",
      { answer: "line\r\n\tx\u0001" },
      { answer: "synthetic-repaired" },
      ["answer"],
    ],
    [
      "padded question",
      { question: "  synthetic-padded  " },
      { question: "synthetic-padded" },
      ["question"],
    ],
    // The one case here the response schema itself refuses before the write: the check is of the row after it.
    ["negative sort_order", { sortOrder: -1 }, { sort_order: 2 }, ["sort_order"]],
  ])(
    "TC-API-ADM-CNT-006-107 %s: 200, the value is repaired, updated_at advances and the Audit Event names the changed field only",
    async (_label, stored, changes, expected) => {
      await seedTarget(stored);
      const data = await dataOf(
        await appFor().update(TARGET, { ...changes, expected_updated_at: SEEDED_WIRE }, KEY),
        200,
      );
      expect(data).toMatchObject(changes);
      expect((data.updated_at as string) > SEEDED_WIRE).toBe(true);
      expect((await faqs())[0]).toMatchObject(changes);
      const events = await audits();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ audit_result: "COMMITTED", changed_fields: expected });
    },
  );
});

describe("TC-API-ADM-CNT-006-201 markup is stored as sent and no Audit Event or log holds a question or an answer (SEC-WEB-017, SEC-WEB-018, OBS-AUD-006)", () => {
  it("TC-API-ADM-CNT-006-201 <script>, <img onerror> and a Markdown link are stored unchanged by a create and an update and returned as strings", async () => {
    await oneEvent();
    const question = "<b>synthetic-markup-question</b>";
    const answer =
      '<script>alert("synthetic")</script>\n<img src=x onerror=alert(1)>\n[link](https://example.com/a)';
    const app = appFor();
    const created = await dataOf(await app.create({ question, answer }, KEY), 201);
    expect(created).toMatchObject({ question, answer });
    expect((await faqs())[0]).toMatchObject({ question, answer });
    const updated = await dataOf(
      await app.update(
        created.faq_ref as string,
        { answer: `${answer}\n<i>more</i>`, expected_updated_at: created.updated_at },
        OTHER_KEY,
      ),
      200,
    );
    expect(updated.answer).toBe(`${answer}\n<i>more</i>`);
    expect((await faqs())[0]?.answer).toBe(`${answer}\n<i>more</i>`);
    const markers = ["synthetic-markup-question", "onerror", "<script>", "<i>more</i>"];
    noValueIn(await audits(), markers, "audit");
    noValueIn(await records(), markers, "records");
    noValueIn(app.records, markers, "log");
  });
});

describe("TC-API-ADM-CNT-006-202 a PATCH or POST that carries a server field changes nothing (SEC-API-012, SPEC-110 §46.1 item 7)", () => {
  it("TC-API-ADM-CNT-006-202 state, published_at, event_id (and sort_order in a create) are 400; the row, the records and the Audit Events stay as they were", async () => {
    await seedTarget();
    const before = await world();
    for (const [field, value] of [
      ["state", "PUBLISHED"],
      ["published_at", "2026-12-02T00:00:00.000Z"],
      ["event_id", "1"],
    ] as const) {
      await expectError(
        await appFor().update(
          TARGET,
          { question: "synthetic-changed", expected_updated_at: SEEDED_WIRE, [field]: value },
          KEY,
        ),
        400,
        "VALIDATION_FAILED",
        field,
      );
      await expectError(
        await appFor().create({ ...CREATED, [field]: value }, KEY),
        400,
        "VALIDATION_FAILED",
        `create ${field}`,
      );
    }
    await expectError(
      await appFor().create({ ...CREATED, sort_order: 3 }, KEY),
      400,
      "VALIDATION_FAILED",
      "create sort_order",
    );
    expect(await world()).toEqual(before);
  });
});
