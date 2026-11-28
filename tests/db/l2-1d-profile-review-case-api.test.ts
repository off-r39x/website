// PR-L2-1d C1 (TC-REL-AUTH-009-005, G3+G4): API-AUTH-003 from a signed JWT to a real PostgreSQL 17 when the Business
// Profile INSERT returns no row and the reselect finds none (REL-AUTH-009, SPEC-110 §49, §61 Acceptance 49, SPEC-150
// §66 Acceptance 53). Built like tests/db/l2-1b-profile-provision-api.test.ts: the synthetic Identity directory view,
// createPrincipalRepository and createCurrentProfileRepository on app_api_runtime (verified TLS). The zero-row state is
// the test-database trigger of tests/harness/db/profile-provision-faults.ts (a harness injection point, not a
// SPEC-170 Fault Point). The app logger and the database logger both write to collected sinks and every line is checked
// (OBS-LOG-004, DB-XFN-004, REL-REC-015, SEC-PII-002). Every refusal also asserts the rows (TST-GEN-002). Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only (Emails under
// example.test).
import { readFile } from "node:fs/promises";
import { errorSchema } from "@off-r39x/api-contract";
import { generateKeyPair, SignJWT } from "jose";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import { createTokenVerifier } from "../../packages/auth/src/index.ts";
import {
  createCurrentProfileRepository,
  createDatabase,
  createPrincipalRepository,
} from "../../packages/db/src/index.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  installCaseInsertFault,
  installProfileInsertSuppression,
} from "../harness/db/profile-provision-faults.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const PROVISION = "/api/v1/self/profile/provision";
const ISSUER = "https://issuer.example.test";
const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const A = "00000000-0000-4000-8000-0000000000a1"; // verified, Profile (the witness row)
const D = "00000000-0000-4000-8000-0000000001d1"; // verified, no Profile, the Profile INSERT is suppressed
const E = "00000000-0000-4000-8000-0000000001d2"; // verified, no Profile, the Case INSERT fails
const REF_A = "00000000-0000-4000-8000-0000000000b1";
const EMAIL_D = "review-d@example.test";
const EMAIL_E = "review-e@example.test";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let admin: Client;
let runtime: ReturnType<typeof createDatabase>;
let privateKey: CryptoKey;
let verifier: ReturnType<typeof createTokenVerifier>;
/** Every line of the app logger and of the database logger of the current test. */
let appLines: string[] = [];
let databaseLines: string[] = [];

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  await admin.query(
    `INSERT INTO synthetic_provider.identities(subject, current_email, verified) VALUES
       ($1, 'a@example.test', true), ($2, $4, true), ($3, $5, true)`,
    [A, D, E, EMAIL_D, EMAIL_E],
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
    logger: createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, (line) => {
      databaseLines.push(line);
    }),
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
  appLines = [];
  databaseLines = [];
  await admin.query("DELETE FROM app.consistency_review_cases");
  await admin.query("DELETE FROM app.role_assignments");
  await admin.query("DELETE FROM app.business_profiles");
  await admin.query(
    `INSERT INTO app.business_profiles(public_ref, auth_subject, display_name, updated_at)
     VALUES ($1, $2, 'name-of-a', '2026-01-02 03:04:05.678912+00')`,
    [REF_A, A],
  );
}
const profileSnapshot = async () =>
  (await admin.query("SELECT to_jsonb(p) AS j FROM app.business_profiles p ORDER BY id")).rows.map(
    (row) => row.j as Record<string, unknown>,
  );
const profilesOf = async (subject: string) =>
  (
    await admin.query("SELECT public_ref FROM app.business_profiles WHERE auth_subject = $1", [
      subject,
    ])
  ).rows;
const auditCount = async (): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n;
const cases = async () =>
  (
    await admin.query(
      `SELECT public_ref::text AS public_ref, dedupe_key, reason_code, auth_subject::text AS auth_subject,
              resolved_at FROM app.consistency_review_cases ORDER BY id`,
    )
  ).rows as {
    public_ref: string;
    dedupe_key: string;
    reason_code: string;
    auth_subject: string;
    resolved_at: Date | null;
  }[];

async function tokenFor(subject: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: subject, iss: ISSUER, aud: "api", iat: now, exp: now + 900 })
    .setProtectedHeader({ alg: "EdDSA", kid: "synthetic-key" })
    .sign(privateKey);
}

function makeApp() {
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger: createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, (line) => {
      appLines.push(line);
    }),
    auth: { verifier, store: createPrincipalRepository(runtime.pool) },
    rateLimit: createTestRateLimit().rateLimit,
    profiles: createCurrentProfileRepository(runtime.pool),
  });
  return async (subject: string) =>
    app.request(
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
}
const allLines = () => [...appLines, ...databaseLines];

describe("TC-REL-AUTH-009-005 API-AUTH-003 answers 409 CONSISTENCY_REVIEW_REQUIRED after the Case is committed (REL-AUTH-009, SPEC-110 §49 / §61 Acceptance 49, SEC-ERR-001..003, SEC-PII-002, DB-XFN-004, OBS-LOG-004, REL-REC-015)", () => {
  it("D (verified, no Profile, the INSERT returns no row): 409 with the fixed envelope, the Case is already committed when the response arrives, no Profile is created, and a resend is 409 on the same single Case", async () => {
    await resetRows();
    const profilesBefore = await profileSnapshot();
    const auditBefore = await auditCount();
    const provision = makeApp();
    const fault = await installProfileInsertSuppression(admin, D);
    try {
      const res = await provision(D);
      expect(res.status).toBe(409);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const requestId = res.headers.get("X-Request-Id");
      expect(requestId).toMatch(UUID_V4);
      const text = await res.text();
      const body = JSON.parse(text) as { error: Record<string, unknown> };
      expect(Object.keys(body)).toEqual(["error"]);
      expect(errorSchema.safeParse(body).success).toBe(true);
      expect(Object.keys(body.error).sort()).toEqual([
        "code",
        "details",
        "message",
        "request_id",
        "retryable",
      ]);
      expect(body.error.code).toBe("CONSISTENCY_REVIEW_REQUIRED");
      expect(body.error.retryable).toBe(false);
      expect(body.error.details).toBeNull();
      expect(body.error.request_id).toBe(requestId);
      expect(typeof body.error.message).toBe("string");

      // The Case is committed by the time the response exists (read through another connection).
      const opened = await cases();
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatchObject({
        reason_code: REASON,
        auth_subject: D,
        dedupe_key: `r150:${REASON}:auth_subject:${D}:epoch-1`,
        resolved_at: null,
      });
      // Nothing of the Case, the reason or the Auth Subject reaches the response (SPEC-110 §49).
      for (const value of [
        opened[0]?.public_ref ?? "",
        opened[0]?.dedupe_key ?? "",
        REASON,
        D,
        EMAIL_D,
        "r150:",
      ])
        expect(text, value).not.toContain(value);
      expect(await profilesOf(D)).toEqual([]);
      expect(await profileSnapshot()).toEqual(profilesBefore);

      const again = await provision(D);
      expect(again.status).toBe(409);
      const second = JSON.parse(await again.text()) as { error: Record<string, unknown> };
      expect(second.error.code).toBe("CONSISTENCY_REVIEW_REQUIRED");
      expect(second.error.message).toBe(body.error.message);
      expect(second.error.request_id).not.toBe(body.error.request_id);
      expect(await cases()).toEqual(opened);
      expect(await fault.raised()).toBe(2);
      // Two 409 responses and one Case write no Audit Event.
      expect(await auditCount()).toBe(auditBefore);
    } finally {
      await fault.remove();
    }

    // The two request logs: operation, route, status and result (the level and failure_class of a 409 are not asserted).
    const completed = appLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.event_name === "http.request.completed");
    expect(completed).toHaveLength(2);
    for (const record of completed)
      expect(record).toMatchObject({
        operation_id: "API-AUTH-003",
        http_route: PROVISION,
        http_method: "POST",
        http_status: 409,
        result: "REJECTED",
      });
    // No log line of either logger carries the Auth Subject, the dedupe key or the Email.
    expect(appLines.length).toBeGreaterThan(0);
    const logs = allLines().join("\n");
    for (const value of [D, "r150:", EMAIL_D]) expect(logs, value).not.toContain(value);
  });

  it("E (verified, no Profile, the INSERT returns no row and the Case INSERT fails): 500 INTERNAL_ERROR, not 409; neither a Case nor a Profile is left", async () => {
    await resetRows();
    const profilesBefore = await profileSnapshot();
    const provision = makeApp();
    const suppression = await installProfileInsertSuppression(admin, E);
    const failure = await installCaseInsertFault(admin, { sqlstate: "P0001", times: Infinity });
    try {
      const res = await provision(E);
      expect(res.status).toBe(500);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const text = await res.text();
      const body = JSON.parse(text) as { error: Record<string, unknown> };
      expect(errorSchema.safeParse(body).success).toBe(true);
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body.error.retryable).toBe(false);
      expect(body.error.details).toBeNull();
      for (const value of [E, EMAIL_E, REASON, "r150:"]) expect(text, value).not.toContain(value);
      expect(await failure.raised()).toBe(1);
      expect(await suppression.raised()).toBe(1);
    } finally {
      await failure.remove();
      await suppression.remove();
    }
    expect(await cases()).toEqual([]);
    expect(await profilesOf(E)).toEqual([]);
    expect(await profileSnapshot()).toEqual(profilesBefore);
    const logs = allLines().join("\n");
    for (const value of [E, EMAIL_E, "r150:"]) expect(logs, value).not.toContain(value);
  });
});
