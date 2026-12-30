// Real-PostgreSQL setup of the PR-L2-5b-1 cases (API-ADM-CNT-003 / 004): createApp with the FAQ repository
// (`createFaqItemRepository`) and the Capability denial repository on the app_api_runtime role (verified TLS), a stub
// Principal source (a verified Administrator; the reads write nothing, so no Profile row is needed), the in-memory rate
// limit and a synthetic list cursor key. The setup (administrator) connection writes the synthetic rows, the stored values
// that no Operation could write included. Test only. Needs TEST_DATABASE_URL and TEST_DATABASE_CA: it fails, never skips.
import { readFile } from "node:fs/promises";
import { createLogger } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { createApp } from "../../../apps/api/src/api/app.ts";
import * as dbPackage from "../../../packages/db/src/index.ts";
import { createRecordingAuditWriteFailureMetrics } from "../api/audit-write-failure-metrics.ts";
import { principalRow, ref, SUBJECT } from "../api/owner-order-detail.ts";
import { mutationHeaders, rolePrincipal } from "../api/role-assignment-rig.ts";
import { syntheticCursorKey } from "../pagination.ts";
import { createTestRateLimit, peer } from "../rate-limit/api.ts";
import { prepareFoundationDatabase } from "./foundation.ts";
import { insertEvent, insertFaq, resetPublicContent, type State } from "./public-content-rows.ts";

export const EVENT_REF = "10000000-0000-4000-8000-000000000001";
export const SECOND_EVENT_REF = "10000000-0000-4000-8000-000000000002";

export interface FaqAdminDatabase {
  readonly url: string;
  readonly ca: string;
  readonly admin: Client;
  readonly runtime: ReturnType<typeof dbPackage.createDatabase>;
  connect(): Promise<Client>;
  close(): Promise<void>;
}

export async function openFaqAdminDatabase(): Promise<FaqAdminDatabase> {
  const url = process.env.TEST_DATABASE_URL;
  const caPath = process.env.TEST_DATABASE_CA;
  if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");
  const connect = async (): Promise<Client> => {
    const client = new Client({ connectionString: url });
    await client.connect();
    return client;
  };
  const admin = await connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath, "utf8");
  const runtimeUrl = new URL(url);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  const runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
  return {
    url,
    ca,
    admin,
    runtime,
    connect,
    close: async () => {
      await runtime.close();
      await admin.end();
    },
  };
}

/** A fresh app on the pool, signed in as a verified Administrator. `lines` is the Application Log. */
export function faqAdminApp(pool: Pool) {
  const lines: string[] = [];
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: "https://web.example.test",
    ready: async () => true,
    logger: createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, (line) => {
      lines.push(line);
    }),
    rateLimit: trs.rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: SUBJECT }) },
      store: { findByAuthSubject: async () => principalRow("admin") },
    },
    // Spread, so that the file compiles before AppDependencies has `faqItems`.
    ...{
      faqItems: dbPackage.createFaqItemRepository(pool),
      capabilityDenials: dbPackage.createCapabilityDenialRepository(pool),
      listCursorKey: syntheticCursorKey(13, 1),
    },
  });
  const get = async (path: string): Promise<Response> =>
    app.request(
      `https://api.example.test/api/v1/admin/faqs${path}`,
      { headers: { Authorization: "Bearer e30.e30.c2ln" } },
      peer(),
    );
  return {
    lines,
    list: (query = "") => get(query),
    read: (faqRef: string) => get(`/${faqRef}`),
  };
}

export interface FaqSeed {
  ref: string;
  state: State;
  sortOrder: number;
  question?: string;
  answer?: string;
}

/** Removes every public content row and inserts `events` Events (0, 1 or 2); the FAQs belong to the first. */
export async function seedFaqs(admin: Client, faqs: FaqSeed[], events = 1): Promise<void> {
  await resetPublicContent(admin);
  if (events === 0) return;
  const eventId = await insertEvent(admin, { ref: EVENT_REF });
  if (events === 2) await insertEvent(admin, { ref: SECOND_EVENT_REF });
  for (const faq of faqs) await insertFaq(admin, eventId, faq);
}

/**
 * Sets one column of the FAQ row to a literal on the administrator connection (stored values no Operation writes).
 * The column is one of a closed union that only test code writes; the value is a bound parameter.
 */
export async function corruptFaq(
  admin: Client,
  faqRef: string,
  column: "public_ref" | "sort_order" | "published_at" | "updated_at" | "question" | "answer",
  value: string | null,
): Promise<void> {
  const result = await admin.query(
    `UPDATE app.faq_items SET ${column} = $2 WHERE public_ref = $1::uuid`,
    [faqRef, value],
  );
  if (result.rowCount !== 1) throw new Error("Expected exactly one row to be updated");
}

// ---- PR-L2-5b-2: the mutations (API-ADM-CNT-005 / 006) -----------------------------------------------------------------

/** The Business Profile of the Administrator of the mutations: a real row, the idempotency record refers to it. */
export const ADMIN_PROFILE = ref(0xf01);
export const ADMIN_SUBJECT = ref(0xfb1);

export async function seedAdminProfile(admin: Client): Promise<void> {
  await admin.query("DELETE FROM app.business_profiles WHERE public_ref = $1::uuid", [
    ADMIN_PROFILE,
  ]);
  await admin.query(
    "INSERT INTO app.business_profiles(public_ref, auth_subject) VALUES ($1::uuid, $2::uuid)",
    [ADMIN_PROFILE, ADMIN_SUBJECT],
  );
}

/**
 * A fresh app (and so a fresh rate limit) with the FAQ repository on `pool`, the denial repository on `denialPool`, a
 * recording logger and Audit failure metric, signed in as the Administrator of `ADMIN_PROFILE`.
 */
export function faqMutationApp(pool: Pool, denialPool: Pool = pool) {
  const principal = rolePrincipal("admin");
  const actor: typeof principal = {
    directory: { authSubject: ADMIN_SUBJECT, emailVerified: true },
    profile: { id: "1", publicRef: ADMIN_PROFILE, authSubject: ADMIN_SUBJECT },
    roles: principal.roles,
  };
  const records: Record<string, unknown>[] = [];
  const metrics = createRecordingAuditWriteFailureMetrics();
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: "https://web.example.test",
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
      faqItems: dbPackage.createFaqItemRepository(pool),
      capabilityDenials: dbPackage.createCapabilityDenialRepository(denialPool),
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
      `https://api.example.test${path}`,
      { method, headers: mutationHeaders(key), body: JSON.stringify(body) },
      peer(),
    );
  return {
    records,
    metrics,
    create: (body: unknown, key: string) => send("POST", "/api/v1/admin/faqs", body, key),
    update: (faqRef: string, body: unknown, key: string) =>
      send("PATCH", `/api/v1/admin/faqs/${faqRef}`, body, key),
    /** PR-L2-5b-3: API-ADM-CNT-007 / 008 / 015. */
    publication: (
      command: "publish" | "archive" | "restore-draft",
      faqRef: string,
      expected: string,
      key: string,
    ) =>
      send(
        "POST",
        `/api/v1/admin/faqs/${faqRef}/${command}`,
        { expected_updated_at: expected },
        key,
      ),
  };
}
