// PR-L2-1d C6 (TC-OBS-REC-004-001, G10 hot concurrency): two concurrent API-AUTH-003 requests of one incident, on a real
// PostgreSQL 17, write one OPEN and one DEDUPE line (or two DEDUPE lines) of consistency_review.lifecycle.changed, all
// naming the one Case that exists (SPEC-160 OBS-REC-004, OBS-REC-005, OBS-REC-007; REL-AUTH-009, DB-XFN-002,
// TST-CON-001..003). The barrier is PostgreSQL's own lock wait (pg_stat_activity), not a sleep: an admin connection
// holds the epoch-1 Case key uncommitted, both requests block on it, then the holder rolls back or commits. A separate
// file from tests/db/l2-1d-review-lifecycle-api.test.ts, as the precedent tests/db/l2-1b-profile-provision-concurrency
// .test.ts keeps races apart. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Synthetic data only (Emails under example.test).
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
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
import { createLogger } from "../../packages/observability/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { installProfileInsertSuppression } from "../harness/db/profile-provision-faults.ts";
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
const A = "00000000-0000-4000-8000-0000000000a1"; // verified, Profile (the warm-up and witness row)
const C = "00000000-0000-4000-8000-0000000002d8"; // verified, no Profile, the Profile INSERT is suppressed
const REF_A = "00000000-0000-4000-8000-0000000000b1";
const EMAIL_C = "lifecycle-c@example.test";
/** Poll limit for the barrier: below lock_timeout (1000 ms), so a blocked backend is not yet retried. */
const BARRIER_MS = 700;
const N = 2;

let admin: Client;
let ca: string;
let runtime: ReturnType<typeof createDatabase>;
let privateKey: CryptoKey;
let verifier: ReturnType<typeof createTokenVerifier>;
let appLines: Record<string, unknown>[] = [];

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  await admin.query(
    `INSERT INTO synthetic_provider.identities(subject, current_email, verified) VALUES
       ($1, 'a@example.test', true), ($2, $3, true)`,
    [A, C, EMAIL_C],
  );
  ca = await readFile(caPath as string, "utf8");
  runtime = createDatabase({
    connectionString: runtimeUrl().href,
    environment: "test",
    service: "api",
    ca,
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

function runtimeUrl(): URL {
  const target = new URL(url as string);
  target.username = "app_api_runtime";
  target.password = "";
  target.search = "";
  return target;
}
/** The runtime role over verified TLS with the options of createDatabase, and `max` connections. */
function runtimePool(max: number): Pool {
  const target = runtimeUrl();
  const pool = new Pool({
    connectionString: target.href,
    max,
    min: 0,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000,
    ssl: { rejectUnauthorized: true, servername: target.hostname, checkServerIdentity, ca },
    application_name: "r39x/test/api",
    options:
      "-c timezone=UTC -c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=8000",
  });
  pool.on("error", () => undefined);
  return pool;
}
async function resetRows(): Promise<void> {
  appLines = [];
  await admin.query("DELETE FROM app.consistency_review_cases");
  await admin.query("DELETE FROM app.role_assignments");
  await admin.query("DELETE FROM app.business_profiles");
  await admin.query(
    `INSERT INTO app.business_profiles(public_ref, auth_subject, display_name, updated_at)
     VALUES ($1, $2, 'name-of-a', '2026-01-02 03:04:05.678912+00')`,
    [REF_A, A],
  );
}
async function tokenFor(subject: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: subject, iss: ISSUER, aud: "api", iat: now, exp: now + 900 })
    .setProtectedHeader({ alg: "EdDSA", kid: "synthetic-key" })
    .sign(privateKey);
}
async function blockedRuntimeBackends(): Promise<number> {
  return (
    await admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND usename = 'app_api_runtime'
          AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
    )
  ).rows[0].n;
}
async function untilBlocked(expected: number): Promise<void> {
  const giveUp = performance.now() + BARRIER_MS;
  while (performance.now() < giveUp) {
    if ((await blockedRuntimeBackends()) >= expected) return;
    await delay(5);
  }
  throw new Error(
    `barrier not reached: ${await blockedRuntimeBackends()} of ${expected} backends blocked on the Case key`,
  );
}
const cases = async () =>
  (
    await admin.query(
      "SELECT id::text AS id, public_ref::text AS public_ref, dedupe_key FROM app.consistency_review_cases ORDER BY id",
    )
  ).rows as { id: string; public_ref: string; dedupe_key: string }[];
const lifecycleLines = () => appLines.filter((line) => line.event_name === EVENT);

async function race(release: "ROLLBACK" | "COMMIT") {
  await resetRows();
  const profilePool = runtimePool(N + 1);
  const holder = new Client({ connectionString: url });
  const auditBefore = (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0]
    .n as number;
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger: createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, (line) => {
      appLines.push(JSON.parse(line) as Record<string, unknown>);
    }),
    auth: { verifier, store: createPrincipalRepository(runtime.pool) },
    rateLimit: createTestRateLimit().rateLimit,
    profiles: createCurrentProfileRepository(profilePool),
  });
  const send = (token: string) =>
    app.request(
      `${API}${PROVISION}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: WEB,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      peer(),
    );
  const suppression = await installProfileInsertSuppression(admin, C);
  try {
    // Warm every connection of both pools and sign the tokens first, so no request waits for a TLS handshake or a
    // signature inside the race window (the lock wait must begin well inside lock_timeout).
    const warm = await Promise.all(Array.from({ length: N }, () => profilePool.connect()));
    for (const client of warm) client.release();
    const primed = await Promise.all(
      Array.from({ length: N }, async () => send(await tokenFor(A))),
    );
    expect(primed.map((res) => res.status)).toEqual([200, 200]);
    const tokens = await Promise.all(Array.from({ length: N }, () => tokenFor(C)));
    appLines = [];

    await holder.connect();
    await holder.query("BEGIN");
    const holderRef = (
      await holder.query(
        `INSERT INTO app.consistency_review_cases(dedupe_key, reason_code, auth_subject)
         VALUES ($1, $2, $3) RETURNING public_ref::text AS public_ref`,
        [`r150:${REASON}:auth_subject:${C}:epoch-1`, REASON, C],
      )
    ).rows[0].public_ref as string;
    const calls = tokens.map((token) => send(token));
    await untilBlocked(N);
    await holder.query(release);
    const responses = await Promise.all(calls);
    return { holderRef, responses, auditBefore };
  } finally {
    await holder.end().catch(() => undefined);
    await suppression.remove();
    await profilePool.end();
  }
}

describe("TC-OBS-REC-004-001 two concurrent provisions of one incident write one OPEN and one DEDUPE, or two DEDUPE, all naming the one Case (OBS-REC-004, OBS-REC-005, OBS-REC-007, REL-AUTH-009, DB-XFN-002, TST-CON-001..003)", () => {
  const expectEveryResponse409 = async (responses: Response[]) => {
    for (const res of responses) {
      expect(res.status).toBe(409);
      const text = await res.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        "CONSISTENCY_REVIEW_REQUIRED",
      );
      for (const value of [C, REASON, "OPEN", "DEDUPE", "r150:"])
        expect(text, value).not.toContain(value);
    }
  };
  const expectLinesMatchResponses = (responses: Response[]) => {
    const requestIds = responses.map((res) => res.headers.get("X-Request-Id"));
    expect(new Set(requestIds).size).toBe(N);
    // One line per request: each request_id appears once.
    expect(
      lifecycleLines()
        .map((line) => line.request_id)
        .sort(),
    ).toEqual([...requestIds].sort());
    for (const line of lifecycleLines())
      expect(line).toMatchObject({
        error_code: REASON,
        target_type: "CONSISTENCY_REVIEW",
        operation_id: "API-AUTH-003",
        actor_type: "AUTHENTICATED_USER",
        actor_ref: testAuthSubjectRef(C),
        is_retry: false,
        level: "ERROR",
        failure_class: "CONSISTENCY_FAILURE",
      });
    const text = JSON.stringify(lifecycleLines());
    for (const value of [C, EMAIL_C, "r150:", ":epoch-"]) expect(text, value).not.toContain(value);
  };

  it("the holder of the Case key rolls back: one request opens the Case (OPEN) and the other converges on it (DEDUPE); both lines carry the Case's Public Reference, not the rolled-back holder's", async () => {
    const r = await race("ROLLBACK");
    await expectEveryResponse409(r.responses);
    const rows = await cases();
    expect(rows).toHaveLength(1);
    const only = rows[0] as (typeof rows)[number];
    expect(only.public_ref).not.toBe(r.holderRef);
    expect(lifecycleLines()).toHaveLength(N);
    expect(
      lifecycleLines()
        .map((line) => line.review_lifecycle_action)
        .sort(),
    ).toEqual(["DEDUPE", "OPEN"]);
    for (const line of lifecycleLines()) {
      expect(line.target_ref).toBe(only.public_ref);
      expect(line.consistency_review_ref).toBe(only.public_ref);
      expect(Object.values(line)).not.toContain(only.id);
    }
    const open = lifecycleLines().find((line) => line.review_lifecycle_action === "OPEN");
    const dedupe = lifecycleLines().find((line) => line.review_lifecycle_action === "DEDUPE");
    expect(open).toMatchObject({ result: "SUCCESS" });
    expect(dedupe).toMatchObject({ result: "NOOP" });
    expectLinesMatchResponses(r.responses);
    expect(
      (
        await admin.query("SELECT public_ref FROM app.business_profiles WHERE auth_subject = $1", [
          C,
        ])
      ).rows,
    ).toEqual([]);
    expect((await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n).toBe(
      r.auditBefore,
    );
  }, 30000);

  it("the holder commits: both requests converge on the holder's Case (two DEDUPE lines, no OPEN)", async () => {
    const r = await race("COMMIT");
    await expectEveryResponse409(r.responses);
    const rows = await cases();
    expect(rows).toHaveLength(1);
    expect((rows[0] as (typeof rows)[number]).public_ref).toBe(r.holderRef);
    expect(lifecycleLines()).toHaveLength(N);
    for (const line of lifecycleLines()) {
      expect(line).toMatchObject({
        review_lifecycle_action: "DEDUPE",
        result: "NOOP",
        target_ref: r.holderRef,
        consistency_review_ref: r.holderRef,
      });
    }
    expect(lifecycleLines().filter((line) => line.review_lifecycle_action === "OPEN")).toEqual([]);
    expectLinesMatchResponses(r.responses);
    expect(
      (
        await admin.query("SELECT public_ref FROM app.business_profiles WHERE auth_subject = $1", [
          C,
        ])
      ).rows,
    ).toEqual([]);
    expect((await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n).toBe(
      r.auditBefore,
    );
  }, 30000);
});
