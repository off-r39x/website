// PR-L2-1d C6 (TC-OBS-REC-007-001, TC-OBS-REC-007-002): consistency_review.lifecycle.changed of API-AUTH-003 from a
// signed JWT to a real PostgreSQL 17 (SPEC-160 §22.1, §59 item 71; OBS-REC-004..009, OBS-COR-009, OBS-SEC-007,
// OBS-LOG-004; REL-AUTH-009, REL-REC-016, DB-XFN-004). Built like tests/db/l2-1d-profile-review-case-api.test.ts: the
// synthetic Identity directory view, createPrincipalRepository and createCurrentProfileRepository on app_api_runtime
// (verified TLS). The zero-row state is the test-database trigger of tests/harness/db/profile-provision-faults.ts (a
// harness injection point, not a SPEC-170 Fault Point). The app logger and the database logger also write to one
// ordered list, so "after the COMMIT is confirmed and before the request completes" is asserted from the order of the
// lines (OBS-REC-007). TC-OBS-REC-007-002 sends only the profile store through the commit proxy of
// tests/harness/db/commit-proxy.ts (FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK); that proxy is a plain transport, so this pool
// alone uses ssl: false (the precedent of TC-API-IDM-004-003). Every case also asserts the rows (TST-GEN-002). Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only (Emails under
// example.test).
import { readFile } from "node:fs/promises";
import { generateKeyPair, SignJWT } from "jose";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import { createTokenVerifier } from "../../packages/auth/src/index.ts";
import {
  createCurrentProfileRepository,
  createDatabase,
  createPrincipalRepository,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  installCaseInsertFault,
  installProfileInsertSuppression,
} from "../harness/db/profile-provision-faults.ts";
import { createTestRateLimit, peer, testAuthSubjectRef } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const PROVISION = "/api/v1/self/profile/provision";
const ISSUER = "https://issuer.example.test";
const EVENT = "consistency_review.lifecycle.changed";
const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const A = "00000000-0000-4000-8000-0000000000a1"; // verified, Profile (the witness row)
const D = "00000000-0000-4000-8000-0000000002d1"; // suppression every time: OPEN, DEDUPE, RECURRENCE, DEDUPE
const F = "00000000-0000-4000-8000-0000000002d2"; // suppression once + Case INSERT 40001 once: 201
const G = "00000000-0000-4000-8000-0000000002d3"; // suppression every time + Case INSERT 40001 once: OPEN after a retry
const E = "00000000-0000-4000-8000-0000000002d4"; // Case INSERT P0001 every time: 500
const H = "00000000-0000-4000-8000-0000000002d5"; // Case INSERT 40001 every time: 503
const X = "00000000-0000-4000-8000-0000000002d6"; // lost COMMIT acknowledgement
const Y = "00000000-0000-4000-8000-0000000002d7"; // lost COMMIT request
const REF_A = "00000000-0000-4000-8000-0000000000b1";
const EMAILS: Record<string, string> = {
  [D]: "lifecycle-d@example.test",
  [F]: "lifecycle-f@example.test",
  [G]: "lifecycle-g@example.test",
  [E]: "lifecycle-e@example.test",
  [H]: "lifecycle-h@example.test",
  [X]: "lifecycle-x@example.test",
  [Y]: "lifecycle-y@example.test",
};
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEYS = [
  "timestamp",
  "schema_version",
  "service",
  "environment",
  "event_name",
  "level",
  "result",
  "failure_class",
  "review_lifecycle_action",
  "error_code",
  "target_type",
  "target_ref",
  "consistency_review_ref",
  "business_cause_ref",
  "request_id",
  "operation_id",
  "operation_execution_id",
  "actor_type",
  "actor_ref",
  "is_retry",
].sort();
const TABLE = {
  OPEN: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  RECURRENCE: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  DEDUPE: { level: "ERROR", result: "NOOP", failure_class: "CONSISTENCY_FAILURE" },
} as const;
type Action = keyof typeof TABLE;
type Line = Record<string, unknown>;

let admin: Client;
let runtime: ReturnType<typeof createDatabase>;
let privateKey: CryptoKey;
let verifier: ReturnType<typeof createTokenVerifier>;
/** Every line of the app logger and of the database logger of the current request, in the order written. */
let appLines: Line[] = [];
let databaseLines: Line[] = [];
let ordered: { source: "app" | "db"; line: Line }[] = [];
const sink =
  (source: "app" | "db") =>
  (text: string): void => {
    const line = JSON.parse(text) as Line;
    (source === "app" ? appLines : databaseLines).push(line);
    ordered.push({ source, line });
  };
const dbLogger = () =>
  createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, sink("db"));

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  await admin.query(
    "INSERT INTO synthetic_provider.identities(subject, current_email, verified) VALUES ($1, 'a@example.test', true)",
    [A],
  );
  for (const [subject, email] of Object.entries(EMAILS))
    await admin.query(
      "INSERT INTO synthetic_provider.identities(subject, current_email, verified) VALUES ($1, $2, true)",
      [subject, email],
    );
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca: await readFile(caPath as string, "utf8"),
    logger: dbLogger(),
  });
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  privateKey = keys.privateKey;
  verifier = createTokenVerifier(
    { issuer: ISSUER, audience: "api", jwksUrl: `${ISSUER}/jwks` },
    async () => keys.publicKey,
  );
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

async function resetRows(): Promise<void> {
  await admin.query("DELETE FROM app.consistency_review_cases");
  await admin.query("DELETE FROM app.role_assignments");
  await admin.query("DELETE FROM app.business_profiles");
  await admin.query(
    `INSERT INTO app.business_profiles(public_ref, auth_subject, display_name, updated_at)
     VALUES ($1, $2, 'name-of-a', '2026-01-02 03:04:05.678912+00')`,
    [REF_A, A],
  );
}
const resetLogs = (): void => {
  appLines = [];
  databaseLines = [];
  ordered = [];
};
const profilesOf = async (subject: string) =>
  (
    await admin.query("SELECT public_ref FROM app.business_profiles WHERE auth_subject = $1", [
      subject,
    ])
  ).rows;
const auditCount = async (): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n;
const cases = async (subject?: string) =>
  (
    await admin.query(
      `SELECT id::text AS id, public_ref::text AS public_ref, dedupe_key, resolved_at
         FROM app.consistency_review_cases
        WHERE $1::uuid IS NULL OR auth_subject = $1::uuid ORDER BY id`,
      [subject ?? null],
    )
  ).rows as { id: string; public_ref: string; dedupe_key: string; resolved_at: Date | null }[];

async function tokenFor(subject: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: subject, iss: ISSUER, aud: "api", iat: now, exp: now + 900 })
    .setProtectedHeader({ alg: "EdDSA", kid: "synthetic-key" })
    .sign(privateKey);
}

/** `profilePool` carries the profile store only; the Principal always reads through the normal TLS pool (E-22). */
function makeApp(profilePool: Pool = runtime.pool) {
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger: createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, sink("app")),
    auth: { verifier, store: createPrincipalRepository(runtime.pool) },
    rateLimit: createTestRateLimit().rateLimit,
    profiles: createCurrentProfileRepository(profilePool),
  });
  return async (subject: string) => {
    resetLogs();
    return app.request(
      `${API}${PROVISION}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await tokenFor(subject)}`,
          Origin: WEB,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      peer(),
    );
  };
}

const lifecycleLines = (): Line[] => appLines.filter((line) => line.event_name === EVENT);
const completedLine = (): Line => {
  const found = appLines.filter((line) => line.event_name === "http.request.completed");
  expect(found).toHaveLength(1);
  return found[0] as Line;
};
const dbEvent = (name: string, extra: Line = {}) =>
  databaseLines.filter(
    (line) =>
      line.event_name === name &&
      line.query_name === "profile.provision_current" &&
      Object.entries(extra).every(([key, value]) => line[key] === value),
  );
const positionOf = (source: "app" | "db", line: Line): number =>
  ordered.findIndex((entry) => entry.source === source && entry.line === line);

/** Fields, key set and redaction of one lifecycle line (OBS-REC-006, OBS-REC-008, OBS-SEC-007, DB-XFN-004). */
function expectLifecycleLine(
  line: Line | undefined,
  expected: { action: Action; ref: string; subject: string; res: Response; caseId: string },
): void {
  expect(line).toBeDefined();
  if (!line) return;
  expect(Object.keys(line).sort()).toEqual(KEYS);
  expect(line).toMatchObject({
    service: "API",
    environment: "test",
    event_name: EVENT,
    ...TABLE[expected.action],
    review_lifecycle_action: expected.action,
    error_code: REASON,
    target_type: "CONSISTENCY_REVIEW",
    target_ref: expected.ref,
    consistency_review_ref: expected.ref,
    business_cause_ref: null,
    request_id: expected.res.headers.get("X-Request-Id"),
    operation_id: "API-AUTH-003",
    actor_type: "AUTHENTICATED_USER",
    actor_ref: testAuthSubjectRef(expected.subject),
    is_retry: false,
  });
  expect(String(line.operation_execution_id)).toMatch(UUID_V4);
  expect(line.operation_execution_id).toBe(completedLine().operation_execution_id);
  const text = JSON.stringify(line);
  for (const value of [expected.subject, "r150:", ":epoch-", EMAILS[expected.subject] ?? "~"])
    expect(text, value).not.toContain(value);
  // The Case's internal id is never a value of the line (compared as an exact string value: schema_version is a number).
  expect(
    Object.values(line).filter((value) => typeof value === "string" && value === expected.caseId),
  ).toEqual([]);
  // The only 32-hex value is the subject fingerprint (not a fingerprint of the incident key).
  expect(
    Object.values(line).filter((value) => typeof value === "string" && /[0-9a-f]{32}/.test(value)),
  ).toEqual([testAuthSubjectRef(expected.subject)]);
}

/** The 409 envelope of TC-REL-AUTH-009-005: nothing of the Case, the action or the subject reaches the response. */
async function expect409(res: Response, subject: string): Promise<void> {
  expect(res.status).toBe(409);
  const text = await res.text();
  const body = JSON.parse(text) as { error: Record<string, unknown> };
  expect(Object.keys(body)).toEqual(["error"]);
  expect(body.error.code).toBe("CONSISTENCY_REVIEW_REQUIRED");
  expect(body.error.request_id).toBe(res.headers.get("X-Request-Id"));
  for (const value of [subject, REASON, "r150:", "OPEN", "RECURRENCE", "DEDUPE", "NOOP"])
    expect(text, value).not.toContain(value);
  for (const row of await cases()) expect(text).not.toContain(row.public_ref);
}

describe("TC-OBS-REC-007-001 API-AUTH-003 writes consistency_review.lifecycle.changed after the Case COMMIT is confirmed (OBS-REC-004..009, OBS-COR-009, OBS-SEC-007, OBS-LOG-004, DB-XFN-004, REL-AUTH-009, REL-REC-016, SPEC-160 §59 item 71, TST-GEN-004)", () => {
  it("D: OPEN for the first 409, DEDUPE for the resend, RECURRENCE after the epoch-1 Case is resolved and DEDUPE again; the reference is each time the committed Case's Public Reference", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const provision = makeApp();
    const fault = await installProfileInsertSuppression(admin, D);
    try {
      // (1) OPEN
      const first = await provision(D);
      await expect409(first, D);
      const afterFirst = await cases(D);
      expect(afterFirst).toHaveLength(1);
      const epoch1 = afterFirst[0] as (typeof afterFirst)[number];
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "OPEN",
        ref: epoch1.public_ref,
        subject: D,
        res: first,
        caseId: epoch1.id,
      });
      // The line comes after the transaction's COMMIT was confirmed (db.transaction.completed SUCCESS) and before the
      // request completes (OBS-REC-007): ordered across the two loggers.
      const committed = dbEvent("db.transaction.completed", { result: "SUCCESS" });
      expect(committed).toHaveLength(1);
      const at = positionOf("app", lifecycleLines()[0] as Line);
      expect(at).toBeGreaterThan(positionOf("db", committed[0] as Line));
      expect(at).toBeLessThan(positionOf("app", completedLine()));
      expect(completedLine().request_id).toBe(first.headers.get("X-Request-Id"));

      // (2) DEDUPE on the same Case
      const second = await provision(D);
      await expect409(second, D);
      expect(await cases(D)).toHaveLength(1);
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "DEDUPE",
        ref: epoch1.public_ref,
        subject: D,
        res: second,
        caseId: epoch1.id,
      });
      expect(second.headers.get("X-Request-Id")).not.toBe(first.headers.get("X-Request-Id"));

      // (3) RECURRENCE: the epoch-1 Case is resolved by the administrator (out of band here), a new incident is epoch-2
      await admin.query(
        "UPDATE app.consistency_review_cases SET resolved_at = now(), resolution_note = 'synthetic' WHERE public_ref = $1",
        [epoch1.public_ref],
      );
      const third = await provision(D);
      await expect409(third, D);
      const afterThird = await cases(D);
      expect(afterThird).toHaveLength(2);
      const epoch2 = afterThird[1] as (typeof afterThird)[number];
      expect(epoch2.public_ref).not.toBe(epoch1.public_ref);
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "RECURRENCE",
        ref: epoch2.public_ref,
        subject: D,
        res: third,
        caseId: epoch2.id,
      });

      // (4) DEDUPE on the epoch-2 Case
      // profile_mutation allows 3 requests per 10 s per subject: a fresh app has a fresh in-memory rate limit store,
      // so the rate limit itself is untouched and the fourth request reaches the Case.
      const fourth = await makeApp()(D);
      await expect409(fourth, D);
      expect(await cases(D)).toHaveLength(2);
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "DEDUPE",
        ref: epoch2.public_ref,
        subject: D,
        res: fourth,
        caseId: epoch2.id,
      });
      expect(await profilesOf(D)).toEqual([]);
      expect(await auditCount()).toBe(auditBefore);
    } finally {
      await fault.remove();
    }
  }, 30000);

  it("F (the first attempt fails with 40001, the retry creates the Profile): 201, no lifecycle line and no Case; the retry is only in the database log (OBS-REC-009)", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const provision = makeApp();
    const suppression = await installProfileInsertSuppression(admin, F, { once: true });
    const failure = await installCaseInsertFault(admin, { sqlstate: "40001", times: 1 });
    try {
      const res = await provision(F);
      expect(res.status).toBe(201);
      expect(await failure.raised()).toBe(1);
    } finally {
      await failure.remove();
      await suppression.remove();
    }
    expect(lifecycleLines()).toEqual([]);
    expect(await cases()).toEqual([]);
    expect(await profilesOf(F)).toHaveLength(1);
    expect(await auditCount()).toBe(auditBefore);
    const retries = dbEvent("db.transaction.retry_scheduled", { sqlstate: "40001" });
    expect(retries).toHaveLength(1);
  }, 30000);

  it("G (the first attempt fails with 40001 after the observation, the retry commits the Case): 409 and exactly one OPEN line, written after the attempt-2 COMMIT; is_retry false and no attempt_number (G-d4)", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const provision = makeApp();
    const suppression = await installProfileInsertSuppression(admin, G);
    const failure = await installCaseInsertFault(admin, { sqlstate: "40001", times: 1 });
    try {
      const res = await provision(G);
      await expect409(res, G);
      expect(await failure.raised()).toBe(1);
      const opened = await cases(G);
      expect(opened).toHaveLength(1);
      const only = opened[0] as (typeof opened)[number];
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "OPEN",
        ref: only.public_ref,
        subject: G,
        res,
        caseId: only.id,
      });
      const line = lifecycleLines()[0] as Line;
      expect(line.is_retry).toBe(false);
      expect(line).not.toHaveProperty("attempt_number");
      expect(dbEvent("db.transaction.retry_scheduled", { sqlstate: "40001" })).toHaveLength(1);
      const completed = dbEvent("db.transaction.completed", {
        result: "SUCCESS",
        attempt_number: 2,
      });
      expect(completed).toHaveLength(1);
      expect(positionOf("app", line)).toBeGreaterThan(positionOf("db", completed[0] as Line));
      expect(positionOf("app", line)).toBeLessThan(positionOf("app", completedLine()));
    } finally {
      await failure.remove();
      await suppression.remove();
    }
    expect(await profilesOf(G)).toEqual([]);
    expect(await auditCount()).toBe(auditBefore);
  }, 30000);

  it("E (the Case INSERT fails with P0001): 500 INTERNAL_ERROR, no lifecycle line, no Case", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const provision = makeApp();
    const suppression = await installProfileInsertSuppression(admin, E);
    const failure = await installCaseInsertFault(admin, { sqlstate: "P0001", times: Infinity });
    try {
      const res = await provision(E);
      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INTERNAL_ERROR");
      expect(await failure.raised()).toBe(1);
    } finally {
      await failure.remove();
      await suppression.remove();
    }
    expect(lifecycleLines()).toEqual([]);
    expect(await cases()).toEqual([]);
    expect(await profilesOf(E)).toEqual([]);
    expect(await auditCount()).toBe(auditBefore);
  }, 30000);

  it("H (the Case INSERT fails with 40001 on every attempt): 503 DATABASE_TEMPORARY_FAILURE after reliability.retry.exhausted, no lifecycle line, no Case", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const provision = makeApp();
    const suppression = await installProfileInsertSuppression(admin, H);
    const failure = await installCaseInsertFault(admin, { sqlstate: "40001", times: Infinity });
    try {
      const res = await provision(H);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "DATABASE_TEMPORARY_FAILURE",
      );
      expect(await failure.raised()).toBeGreaterThanOrEqual(2);
    } finally {
      await failure.remove();
      await suppression.remove();
    }
    expect(dbEvent("reliability.retry.exhausted").length).toBeGreaterThanOrEqual(1);
    expect(lifecycleLines()).toEqual([]);
    expect(await cases()).toEqual([]);
    expect(await profilesOf(H)).toEqual([]);
    expect(await auditCount()).toBe(auditBefore);
  }, 30000);
});

describe("TC-OBS-REC-007-002 a COMMIT whose result is unknown writes no lifecycle line; the resend that finds the Case writes DEDUPE (OBS-REC-007, OBS-DB-004, REL-DB-006, REL-AUTH-009, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  async function throughProxy(mode: "drop_ack" | "drop_request") {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    observeDatabase(lossy, dbLogger());
    return { proxy, lossy };
  }

  it("drop_ack (X): 503 DATABASE_TEMPORARY_FAILURE, the Case is committed, no lifecycle line and reliability.unknown_result.opened; a resend over the normal pool is 409 with DEDUPE on that Case", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const suppression = await installProfileInsertSuppression(admin, X);
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      const lost = await makeApp(lossy)(X);
      expect(lost.status).toBe(503);
      expect(((await lost.json()) as { error: { code: string } }).error.code).toBe(
        "DATABASE_TEMPORARY_FAILURE",
      );
      expect(proxy.fired()).toBe(1);
      expect(lifecycleLines()).toEqual([]);
      const unknown = dbEvent("reliability.unknown_result.opened", {
        failure_class: "UNKNOWN_RESULT",
      });
      expect(unknown).toHaveLength(1);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await cases(X);
    expect(committed).toHaveLength(1);
    const only = committed[0] as (typeof committed)[number];
    try {
      const resend = makeApp();
      const res = await resend(X);
      await expect409(res, X);
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "DEDUPE",
        ref: only.public_ref,
        subject: X,
        res,
        caseId: only.id,
      });
      expect(await cases(X)).toHaveLength(1);
      expect(await profilesOf(X)).toEqual([]);
      expect(await auditCount()).toBe(auditBefore);
    } finally {
      await suppression.remove();
    }
  }, 60000);

  it("drop_request (Y): 503, no Case, no lifecycle line; a resend over the normal pool is 409 with OPEN", async () => {
    await resetRows();
    const auditBefore = await auditCount();
    const suppression = await installProfileInsertSuppression(admin, Y);
    const { proxy, lossy } = await throughProxy("drop_request");
    try {
      const lost = await makeApp(lossy)(Y);
      expect(lost.status).toBe(503);
      expect(proxy.fired()).toBe(1);
      expect(lifecycleLines()).toEqual([]);
      expect(await cases(Y)).toEqual([]);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    try {
      const res = await makeApp()(Y);
      await expect409(res, Y);
      const opened = await cases(Y);
      expect(opened).toHaveLength(1);
      const only = opened[0] as (typeof opened)[number];
      expect(lifecycleLines()).toHaveLength(1);
      expectLifecycleLine(lifecycleLines()[0], {
        action: "OPEN",
        ref: only.public_ref,
        subject: Y,
        res,
        caseId: only.id,
      });
      expect(await profilesOf(Y)).toEqual([]);
      expect(await auditCount()).toBe(auditBefore);
    } finally {
      await suppression.remove();
    }
  }, 60000);
});
