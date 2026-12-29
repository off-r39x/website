// PR-L1-4a C1 (G3 DB + G4 API + reliability, real PostgreSQL 17): the Stripe Webhook intake with the real Receipt repository
// (SPEC-070 section 17.1 steps 1-4, SPEC-110 section 32 steps 1-7, SPEC-100 section 22, SPEC-140 SEC-PAY-007 / SEC-KEY-007,
// SPEC-150 REL-WHK-001 / REL-WHK-003, DEV-API-009, SEC-PII-007). The intake is mounted on a throwaway Hono app (the route
// is registered by PR-L1-4c); the verifier is the real one with real signatures over raw bytes; the repository runs as
// app_api_runtime over verified TLS (the column privileges of migrations 0016 and 0017); the dispatch is a spy that answers 202.
// Every result is read back on the administrator connection (TST-CON "fresh connection"). The signature clock is the Test
// Clock 2030-01-01T00:00:00Z (only Date is faked). Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not
// skip) without them. Synthetic data only. Written before the implementation: until the intake, the repository and the
// 0016 grants exist, every case fails.
//
// A second delivery of a RECEIVED Receipt (SPEC-110 section 32 step 9, decided by PR #158): the takeover updates the row
// only when its last update is more than 8 seconds old; otherwise 503 TEMPORARY_UNAVAILABLE without dispatch
// (TC-PAY-WHK-008-002). Parallel deliveries of one Event ID start the business work once (TC-PAY-IDM-003-001): the race
// window is made by a row or index lock that the administrator connection holds until PostgreSQL reports every request
// waiting on it (TST-CON-001), and the dispatch of the winner is held open until the others have answered. A
// REVIEW_REQUIRED duplicate is 200 without dispatch, as SPEC-110 section 32.2 decides (TC-PAY-WHK-008-003).
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebhookReceiptRepository } from "../../packages/db/src/index.ts";
import { createIntakeRig, errorOf } from "../harness/api/stripe-webhook-intake.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { runtimePool, untilBlocked, warmPool } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { OUT_OF_RANGE_INSTANTS, setInstant } from "../harness/db/timestamp-range.ts";
import { installReceiptInsertFault } from "../harness/db/webhook-receipt-faults.ts";
import { FAIL_CLOSED_EVENT } from "../harness/providers/stripe-log-rig.ts";
import {
  checkoutCompletedEvent,
  paddedRaw,
  RAW_MARKERS,
  rawOf,
  sha256Of,
  sign,
  TEST_NOW,
  TEST_SESSION_ID,
  WEBHOOK_SECRET_CURRENT,
  WEBHOOK_SECRET_OTHER,
  WEBHOOK_SECRET_PREVIOUS,
} from "../harness/providers/stripe-webhook-events.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const BOTH = { current: WEBHOOK_SECRET_CURRENT, previous: WEBHOOK_SECRET_PREVIOUS } as const;
const ALLOWLIST = [
  "event_id",
  "event_type",
  "event_created",
  "livemode",
  "object_type",
  "object_id",
  "status",
  "payment_status",
  "amount_total",
  "amount",
  "currency",
  "object_created",
  "expires_at",
  "payment_intent_id",
  "charge_id",
];

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 6);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TEST_NOW * 1000));
});
afterEach(() => {
  vi.useRealTimers();
});

let sequence = 0;
const nextEventId = () => `evt_synthetic_4a_${String(++sequence).padStart(4, "0")}`;
const bodyFor = (id: string, overrides: Record<string, unknown> = {}) =>
  rawOf(checkoutCompletedEvent({ id, ...overrides }));
const rigOn = (on: Pool = pool) =>
  createIntakeRig({ secrets: BOTH, receipts: createWebhookReceiptRepository(on) });
const headers = (raw: string, secret = WEBHOOK_SECRET_CURRENT) => ({
  "Stripe-Signature": sign(raw, secret),
});

const receiptRows = async (id: string) =>
  (
    await admin.query(
      `SELECT to_jsonb(r) - 'id' AS row FROM app.webhook_receipts r WHERE stripe_event_id = $1`,
      [id],
    )
  ).rows.map((row) => row.row as Record<string, unknown>);
/** The repository's format of `updated_at`: UTC, six fractional digits. */
const VERSION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** True when the token names exactly the row's `updated_at` (compared at PostgreSQL's microsecond precision). */
const isVersionOf = async (id: string, token: unknown): Promise<boolean> => {
  expect(token, "updatedAt").toMatch(VERSION);
  const { rows } = await admin.query(
    "SELECT updated_at = $2::timestamptz AS same FROM app.webhook_receipts WHERE stripe_event_id = $1",
    [id, token],
  );
  return rows[0]?.same === true;
};
/** Moves the Receipt's last update `seconds` into the past on the administrator connection. */
const ageReceipt = async (id: string, seconds: number) =>
  await admin.query(
    "UPDATE app.webhook_receipts SET updated_at = clock_timestamp() - make_interval(secs => $2) WHERE stripe_event_id = $1",
    [id, seconds],
  );
const receiptCount = async (): Promise<number> =>
  Number((await admin.query("SELECT count(*) AS n FROM app.webhook_receipts")).rows[0].n);

/** The row count of every table of the app schema, so "nothing was written anywhere" is checked, not assumed. */
async function tableCounts(): Promise<Record<string, number>> {
  const tables = (
    await admin.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename COLLATE \"C\"",
    )
  ).rows.map((row) => row.tablename as string);
  expect(tables).toContain("webhook_receipts");
  expect(tables).toContain("audit_events");
  const counts: Record<string, number> = {};
  for (const table of tables)
    counts[table] = Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);
  return counts;
}

/** How many rows of the app schema contain `text` in their text form, summed over every table. */
async function rowsContaining(text: string): Promise<number> {
  const tables = (
    await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'app'")
  ).rows.map((row) => row.tablename as string);
  let found = 0;
  for (const table of tables)
    found += Number(
      (
        await admin.query(
          `SELECT count(*) AS n FROM app.${table} t WHERE t::text LIKE '%' || $1 || '%'`,
          [text],
        )
      ).rows[0].n,
    );
  return found;
}

/** A pool that counts every connection it hands out and every statement sent without one. */
function countingPool(real: Pool) {
  const counts = { connect: 0, query: 0 };
  const proxy = new Proxy(real, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "connect")
        return (...args: unknown[]) => {
          counts.connect += 1;
          return Reflect.apply(value, target, args);
        };
      if (property === "query")
        return (...args: unknown[]) => {
          counts.query += 1;
          return Reflect.apply(value, target, args);
        };
      return value.bind(target);
    },
  });
  return { pool: proxy as Pool, counts };
}

describe("TC-SEC-PAY-007-002 a request with a bad signature, the wrong mode or a body that is too large or not an Event leaves nothing in the database and takes no connection (SEC-PAY-007, REL-WHK-001, SEC-PAY-012, INV-010-10, real PostgreSQL 17)", () => {
  it("TC-SEC-PAY-007-002 refused requests: 400 / 413, the pool is never asked for a connection or a statement, every app table keeps its row count, webhook_receipts has none of their Event IDs, and a valid request then creates one row", async () => {
    const counted = countingPool(pool);
    const rig = rigOn(counted.pool);
    const before = await tableCounts();
    const receiptsBefore = await receiptCount();

    const ids = Array.from({ length: 8 }, nextEventId);
    const raw = (n: number) => bodyFor(ids[n] as string);
    const requests: [string, number, () => Promise<Response>][] = [
      ["another secret", 400, () => rig.post(raw(0), headers(raw(0), WEBHOOK_SECRET_OTHER))],
      ["no signature header", 400, () => rig.post(raw(1))],
      ["a malformed header", 400, () => rig.post(raw(2), { "Stripe-Signature": "invalid" })],
      ["t= only", 400, () => rig.post(raw(3), { "Stripe-Signature": `t=${TEST_NOW}` })],
      [
        "outside the tolerance",
        400,
        () =>
          rig.post(raw(4), {
            "Stripe-Signature": sign(raw(4), WEBHOOK_SECRET_CURRENT, TEST_NOW - 301),
          }),
      ],
      [
        "an Event of the other Stripe mode",
        400,
        () => {
          const live = bodyFor(ids[5] as string, { livemode: true });
          return rig.post(live, headers(live));
        },
      ],
      [
        "a correctly signed body that is not JSON",
        400,
        () => {
          const broken = `not json ${raw(6)}`;
          return rig.post(broken, headers(broken));
        },
      ],
      [
        "a body of 1 MiB + 1",
        413,
        () => {
          const big = paddedRaw(1_048_577, checkoutCompletedEvent({ id: ids[7] }));
          return rig.post(big, headers(big));
        },
      ],
    ];
    for (const [name, status, send] of requests) {
      const response = await send();
      expect(response.status, name).toBe(status);
    }
    expect(counted.counts, "no connection and no statement was taken").toEqual({
      connect: 0,
      query: 0,
    });
    expect(rig.dispatched).toHaveLength(0);
    expect(await tableCounts()).toEqual(before);
    expect(await receiptCount()).toBe(receiptsBefore);
    const stored = await admin.query(
      "SELECT count(*)::int AS n FROM app.webhook_receipts WHERE stripe_event_id = ANY($1)",
      [ids],
    );
    expect(stored.rows[0].n).toBe(0);

    // Positive control: the same rig, pool and Event shape with a good signature reaches the database exactly once.
    const good = bodyFor(nextEventId());
    expect((await rig.post(good, headers(good))).status).toBe(202);
    expect(counted.counts.connect).toBeGreaterThan(0);
    expect(await receiptCount()).toBe(receiptsBefore + 1);
    expect(rig.dispatched).toHaveLength(1);
  });
});

describe("TC-SEC-KEY-007-002 a request signed with the previous secret still goes through the Event ID dedupe: a PROCESSED Receipt is a 200 that does not dispatch and does not change the row (SEC-KEY-007, PAY-WHK-008, SPEC-180 section 29, real PostgreSQL 17)", () => {
  it("TC-SEC-KEY-007-002 previous-secret request for a PROCESSED Receipt: 200, dispatch 0, the row is exactly as before (state, digest, snapshot, updated_at)", async () => {
    const id = nextEventId();
    await admin.query(
      `INSERT INTO app.webhook_receipts
         (stripe_event_id, event_type, stripe_object_id, livemode, processing_state, payload_sha256, canonical_snapshot, processed_at, updated_at)
       VALUES ($1, 'checkout.session.completed', $2, false, 'PROCESSED', $3, '{"event_id":"seeded"}'::jsonb,
               '2029-12-31T00:00:00Z', '2029-12-31T00:00:00Z')`,
      [id, TEST_SESSION_ID, Buffer.alloc(32, 5)],
    );
    const before = await receiptRows(id);
    const rig = rigOn();
    const raw = bodyFor(id);
    const response = await rig.post(raw, headers(raw, WEBHOOK_SECRET_PREVIOUS));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: {}, meta: { request_id: expect.any(String) } });
    expect(rig.dispatched).toHaveLength(0);
    expect(await receiptRows(id)).toEqual(before);
    expect(before[0]).toMatchObject({
      processing_state: "PROCESSED",
      updated_at: "2029-12-31T00:00:00+00:00",
    });
  });

  it("TC-SEC-KEY-007-002 the previous secret does not extend the tolerance in the database path either: 301 seconds old is 400 and no row is written", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    const response = await rig.post(raw, {
      "Stripe-Signature": sign(raw, WEBHOOK_SECRET_PREVIOUS, TEST_NOW - 301),
    });
    expect(response.status).toBe(400);
    expect(await receiptRows(id)).toEqual([]);
    expect(rig.dispatched).toHaveLength(0);
  });

  it("TC-SEC-KEY-007-002 a new Event signed with the previous secret is received like any other: one RECEIVED row and one dispatch", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    expect((await rig.post(raw, headers(raw, WEBHOOK_SECRET_PREVIOUS))).status).toBe(202);
    expect((await receiptRows(id))[0]).toMatchObject({ processing_state: "RECEIVED" });
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
  });
});

describe("TC-PAY-WHK-007-001 a new Event leaves exactly one RECEIVED Receipt with the raw body's digest and a minimal snapshot, and the raw body, the address, the mail address, the card and the metadata are nowhere in the database (PAY-WHK-007, SEC-PAY-008, SEC-PII-007, PAY-SEC-003, DEV-API-009, API-WHK-001, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-007-001 a checkout.session.completed Event full of personal data: dispatch once with receipt RECEIVED / created, one row with the plan's columns and a snapshot that is the allowlist with the Event's values", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    const response = await rig.post(raw, headers(raw));
    expect(response.status).toBe(202);
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.dispatched[0]?.event.id).toBe(id);
    expect(rig.dispatched[0]?.receipt).toEqual({
      stripeEventId: id,
      state: "RECEIVED",
      created: true,
      updatedAt: expect.stringMatching(VERSION),
    });
    expect(await isVersionOf(id, rig.dispatched[0]?.receipt.updatedAt)).toBe(true);

    const rows = (
      await admin.query(
        `SELECT stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode, processing_state,
                encode(payload_sha256, 'hex') AS digest, canonical_snapshot, canonical_snapshot::text AS snapshot_text,
                processed_at, last_error_code
           FROM app.webhook_receipts WHERE stripe_event_id = $1`,
        [id],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      stripe_event_id: id,
      event_type: "checkout.session.completed",
      stripe_object_id: TEST_SESSION_ID,
      stripe_account_id: null,
      livemode: false,
      processing_state: "RECEIVED",
      digest: sha256Of(raw).toString("hex"),
      processed_at: null,
      last_error_code: null,
    });
    const snapshot = row.canonical_snapshot as Record<string, unknown>;
    for (const key of Object.keys(snapshot)) expect(ALLOWLIST).toContain(key);
    expect(snapshot).toEqual({
      event_id: id,
      event_type: "checkout.session.completed",
      event_created: TEST_NOW - 5,
      livemode: false,
      object_type: "checkout.session",
      object_id: TEST_SESSION_ID,
      status: "complete",
      payment_status: "paid",
      amount_total: 1000,
      currency: "jpy",
      object_created: TEST_NOW - 60,
      expires_at: TEST_NOW + 3600,
      payment_intent_id: "pi_synthetic0001",
    });
    for (const forbidden of [
      "example.com",
      "Synthetic",
      "0000",
      "order_ref",
      "customer",
      "shipping",
      "billing",
      "payment_method",
      "metadata",
    ])
      expect(row.snapshot_text, forbidden).not.toContain(forbidden);
    expect(row.snapshot_text).not.toBe(raw);
    expect(String(row.snapshot_text).length).toBeLessThan(raw.length);
  });

  it("TC-PAY-WHK-007-001 neither the raw body nor any of its personal values is in any row of any table of the app schema; an Event whose account is null leaves stripe_account_id null and puts no account in the snapshot, and an Event with an account makes no row (SPEC-070 section 8, UCR-070-003 in PR #158)", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id, { account: null });
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    expect((await receiptRows(id))[0]).toMatchObject({ stripe_account_id: null });
    expect((await receiptRows(id))[0]?.canonical_snapshot as object).not.toHaveProperty("account");
    const connectedId = nextEventId();
    const connected = bodyFor(connectedId, { account: "acct_synthetic0001" });
    expect((await rig.post(connected, headers(connected))).status).toBe(400);
    expect(await receiptRows(connectedId)).toHaveLength(0);
    for (const marker of [
      ...RAW_MARKERS,
      '"line1"',
      "last4",
      "client_ref_synthetic0001",
      "cus_synthetic0001",
      raw.slice(0, 200),
    ])
      expect(await rowsContaining(marker), marker).toBe(0);
  });

  it("TC-PAY-WHK-007-001 a test-mode Event sent to a live-mode intake is refused and leaves nothing, so the livemode column only ever holds the environment's own mode", async () => {
    const id = nextEventId();
    const rig = createIntakeRig({
      secrets: BOTH,
      mode: "live",
      receipts: createWebhookReceiptRepository(pool),
    });
    const raw = bodyFor(id, { livemode: false });
    expect((await rig.post(raw, headers(raw))).status).toBe(400);
    expect(await receiptRows(id)).toEqual([]);
    const liveId = nextEventId();
    const liveRaw = bodyFor(liveId, { livemode: true });
    expect((await rig.post(liveRaw, headers(liveRaw))).status).toBe(202);
    expect((await receiptRows(liveId))[0]).toMatchObject({ livemode: true });
  });
});

describe("TC-PAY-WHK-008-001 a second delivery of an Event ID with a PROCESSED or IGNORED Receipt does no business work and changes no row; FAILED_RETRYABLE is dispatched again as the same Event (PAY-WHK-008, OBS-WHK-002, API-WHK-001, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-008-001 created, then PROCESSED and IGNORED: 200 with an empty data object, no dispatch, the row identical (also when the second body differs), and FAILED_RETRYABLE is dispatched with created false and the row untouched", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    expect(rig.dispatched).toHaveLength(1);
    const first = await receiptRows(id);

    for (const state of ["PROCESSED", "IGNORED"] as const) {
      await admin.query(
        "UPDATE app.webhook_receipts SET processing_state = $2 WHERE stripe_event_id = $1",
        [id, state],
      );
      const stable = await receiptRows(id);
      // The same Event again, and the same Event ID with another body (an unsigned-by-first-body difference): both are
      // answered from the stored Receipt, and neither the digest nor the snapshot is overwritten.
      for (const delivery of [raw, bodyFor(id, { pending_webhooks: 9 })]) {
        const response = await rig.post(delivery, headers(delivery));
        expect(response.status, `${state}`).toBe(200);
        expect(await response.json()).toEqual({
          data: {},
          meta: { request_id: expect.any(String) },
        });
        expect(await receiptRows(id)).toEqual(stable);
      }
      expect(rig.dispatched, state).toHaveLength(1);
    }
    expect((await receiptRows(id))[0]?.payload_sha256).toBe(first[0]?.payload_sha256);

    await admin.query(
      "UPDATE app.webhook_receipts SET processing_state = 'FAILED_RETRYABLE' WHERE stripe_event_id = $1",
      [id],
    );
    const failed = await receiptRows(id);
    const retry = await rig.post(raw, headers(raw));
    expect(retry.status).toBe(202);
    expect(rig.dispatched).toHaveLength(2);
    expect(rig.dispatched[1]?.receipt).toEqual({
      stripeEventId: id,
      state: "FAILED_RETRYABLE",
      created: false,
      updatedAt: expect.stringMatching(VERSION),
    });
    expect(await isVersionOf(id, rig.dispatched[1]?.receipt.updatedAt)).toBe(true);
    expect(await receiptRows(id)).toEqual(failed);
  });
});

describe("TC-PAY-WHK-008-002 a second delivery of a RECEIVED Receipt starts no business work while the Receipt was updated within 8 seconds (503 TEMPORARY_UNAVAILABLE, the row unchanged), and the delivery that takes over an older one is dispatched as the same Event (SPEC-110 section 32 step 9 / section 32.2, PAY-WHK-008, PAY-IDM-003, API-WHK-001, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-008-002 a Receipt the first delivery created just now: 503 TEMPORARY_UNAVAILABLE (retryable, nothing of the Event in the answer), no second dispatch, the row unchanged and no second row", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    expect(await isVersionOf(id, rig.dispatched[0]?.receipt.updatedAt)).toBe(true);
    const before = await receiptRows(id);
    const { status, error, text } = await errorOf(await rig.post(raw, headers(raw)));
    expect(status).toBe(503);
    expect(error.code).toBe("TEMPORARY_UNAVAILABLE");
    expect(error.retryable).toBe(true);
    expect(error.details).toBeNull();
    expect(text).not.toContain(id);
    expect(rig.dispatched).toHaveLength(1);
    expect(await receiptRows(id)).toEqual(before);
  });

  it("TC-PAY-WHK-008-002 a RECEIVED Receipt last updated 9 seconds ago: the next delivery takes it over and is dispatched once with created false and the updated_at the takeover wrote; the state stays RECEIVED and only updated_at changes; a delivery right after it is 503 without dispatch", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    await ageReceipt(id, 9);
    const [aged] = await receiptRows(id);
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    expect(rig.dispatched).toHaveLength(2);
    expect(rig.dispatched[1]?.receipt).toEqual({
      stripeEventId: id,
      state: "RECEIVED",
      created: false,
      updatedAt: expect.stringMatching(VERSION),
    });
    expect(await isVersionOf(id, rig.dispatched[1]?.receipt.updatedAt)).toBe(true);
    const [after] = await receiptRows(id);
    expect(after?.updated_at).not.toEqual(aged?.updated_at);
    const { updated_at: _a, ...restAfter } = after as Record<string, unknown>;
    const { updated_at: _b, ...restAged } = aged as Record<string, unknown>;
    expect(restAfter).toEqual(restAged);

    const { status, error } = await errorOf(await rig.post(raw, headers(raw)));
    expect(status).toBe(503);
    expect(error.code).toBe("TEMPORARY_UNAVAILABLE");
    expect(rig.dispatched).toHaveLength(2);
    expect(await receiptRows(id)).toEqual([after]);
  });
});

describe("TC-PAY-IDM-003-001 parallel deliveries of one Event ID start the business work exactly once: the one that creates the Receipt, or the one that takes over a stale RECEIVED Receipt, is dispatched and every other is 503 TEMPORARY_UNAVAILABLE (PAY-IDM-003, PAY-WHK-007, PAY-WHK-008, SPEC-110 section 32 steps 6 and 9, INV-010-10, TST-CON-001, real PostgreSQL 17)", () => {
  const racePool = () =>
    runtimePool(url as string, ca, 8, { lockMs: 5000, applicationName: "r39x/test/api-whk-race" });

  it.each([2, 8])(
    "TC-PAY-IDM-003-001 %i deliveries of a new Event ID, all waiting on the index entry of an uncommitted Receipt of the same ID until it is rolled back: one created and dispatched, the others 503 TEMPORARY_UNAVAILABLE without dispatch, and one RECEIVED row",
    async (n) => {
      const id = nextEventId();
      const raw = bodyFor(id);
      const on = racePool();
      const holder = new Client({ connectionString: url });
      await holder.connect();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await warmPool(on, n);
        const rig = createIntakeRig({
          secrets: BOTH,
          receipts: createWebhookReceiptRepository(on),
          holdDispatch: held,
        });
        await holder.query("BEGIN");
        await holder.query(
          `INSERT INTO app.webhook_receipts
             (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode, processing_state, payload_sha256, canonical_snapshot)
           VALUES ($1, 'checkout.session.completed', NULL, NULL, false, 'RECEIVED', $2, $3::jsonb)`,
          [id, Buffer.alloc(32, 7), JSON.stringify({ event_id: id })],
        );
        const answers = Array.from({ length: n }, () => rig.post(raw, headers(raw)));
        expect(await untilBlocked(admin, n)).toHaveLength(n);
        await holder.query("ROLLBACK");
        // Every request but the one being dispatched answers while the dispatch is still held open.
        const settled = await Promise.race([
          Promise.all(answers.map((a) => a.then((r) => r.status))),
          new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 3000)),
        ]);
        expect(settled, "the dispatched request is still open").toBe("waiting");
        expect(rig.dispatched).toHaveLength(1);
        release();
        const responses = await Promise.all(answers);
        const statuses = responses.map((r) => r.status).sort();
        expect(statuses).toEqual([...Array(n - 1).fill(503), 202].sort());
        for (const response of responses.filter((r) => r.status === 503))
          expect((await errorOf(response)).error.code).toBe("TEMPORARY_UNAVAILABLE");
        expect(rig.dispatched).toHaveLength(1);
        expect(rig.dispatched[0]?.receipt).toMatchObject({ state: "RECEIVED", created: true });
        const rows = await receiptRows(id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ processing_state: "RECEIVED" });
        expect(await isVersionOf(id, rig.dispatched[0]?.receipt.updatedAt)).toBe(true);
      } finally {
        release();
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await on.end();
      }
    },
    60_000,
  );

  it.each([2, 8])(
    "TC-PAY-IDM-003-001 %i deliveries of an Event ID whose RECEIVED Receipt was last updated 30 seconds ago, all waiting on a row lock until it is released: one takes it over and is dispatched (created false), the others 503 TEMPORARY_UNAVAILABLE without dispatch, and updated_at is the winner's",
    async (n) => {
      const id = nextEventId();
      const raw = bodyFor(id);
      expect((await rigOn().post(raw, headers(raw))).status).toBe(202);
      await ageReceipt(id, 30);
      const on = racePool();
      const holder = new Client({ connectionString: url });
      await holder.connect();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await warmPool(on, n);
        const rig = createIntakeRig({
          secrets: BOTH,
          receipts: createWebhookReceiptRepository(on),
          holdDispatch: held,
        });
        await holder.query("BEGIN");
        await holder.query(
          "SELECT 1 FROM app.webhook_receipts WHERE stripe_event_id = $1 FOR UPDATE",
          [id],
        );
        const answers = Array.from({ length: n }, () => rig.post(raw, headers(raw)));
        expect(await untilBlocked(admin, n)).toHaveLength(n);
        await holder.query("COMMIT");
        const settled = await Promise.race([
          Promise.all(answers.map((a) => a.then((r) => r.status))),
          new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 3000)),
        ]);
        expect(settled, "the dispatched request is still open").toBe("waiting");
        expect(rig.dispatched).toHaveLength(1);
        release();
        const responses = await Promise.all(answers);
        expect(responses.map((r) => r.status).sort()).toEqual(
          [...Array(n - 1).fill(503), 202].sort(),
        );
        for (const response of responses.filter((r) => r.status === 503))
          expect((await errorOf(response)).error.code).toBe("TEMPORARY_UNAVAILABLE");
        expect(rig.dispatched[0]?.receipt).toMatchObject({ state: "RECEIVED", created: false });
        expect(await isVersionOf(id, rig.dispatched[0]?.receipt.updatedAt)).toBe(true);
        const rows = await receiptRows(id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ processing_state: "RECEIVED" });
      } finally {
        release();
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await on.end();
      }
    },
    60_000,
  );
});

describe("TC-PAY-WHK-008-003 a second delivery of a REVIEW_REQUIRED Receipt is a 200 that does no business work: no dispatch, the row unchanged and no second row (SPEC-110 section 32.2, PAY-WHK-008, API-WHK-001, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-008-003 a Receipt that is REVIEW_REQUIRED: 200 with an empty data object for the same Event and for the same Event ID with another body", async () => {
    const id = nextEventId();
    const rig = rigOn();
    const raw = bodyFor(id);
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    await admin.query(
      "UPDATE app.webhook_receipts SET processing_state = 'REVIEW_REQUIRED' WHERE stripe_event_id = $1",
      [id],
    );
    const before = await receiptRows(id);
    for (const delivery of [raw, bodyFor(id, { pending_webhooks: 9 })]) {
      const response = await rig.post(delivery, headers(delivery));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: {},
        meta: { request_id: expect.any(String) },
      });
      expect(await receiptRows(id)).toEqual(before);
    }
    expect(rig.dispatched).toHaveLength(1);
  });
});

describe("TC-REL-WHK-003-001 a Receipt that cannot be saved because of a database failure is a 503 that Stripe retries, nothing is dispatched, and the resent Event converges on one Receipt (REL-WHK-003, REL-DB-006, SPEC-110 section 50, FP.WEBHOOK.BEFORE_RECEIPT_COMMIT, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK, real PostgreSQL 17)", () => {
  const expectUnavailable = async (response: Response) => {
    const { status, error } = await errorOf(response);
    expect(status).toBe(503);
    expect(error).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
  };

  it("TC-REL-WHK-003-001 a connection that cannot be made: 503, no dispatch, no row", async () => {
    const closed = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    const dead = new Pool({
      host: "127.0.0.1",
      port: closed,
      user: "app_api_runtime",
      database: "postgres",
      ssl: false,
      max: 1,
      connectionTimeoutMillis: 1500,
    });
    dead.on("error", () => undefined);
    const id = nextEventId();
    const rig = rigOn(dead);
    const raw = bodyFor(id);
    try {
      await expectUnavailable(await rig.post(raw, headers(raw)));
    } finally {
      await dead.end();
    }
    expect(rig.dispatched).toHaveLength(0);
    expect(await receiptRows(id)).toEqual([]);
  });

  it("TC-REL-WHK-003-001 a statement that fails before COMMIT (a trigger of the test database): 503, no dispatch, no row, the fault fired, and the same request after the fault is removed creates the one Receipt", async () => {
    const id = nextEventId();
    const raw = bodyFor(id);
    const fault = await installReceiptInsertFault(admin);
    try {
      const rig = rigOn();
      await expectUnavailable(await rig.post(raw, headers(raw)));
      expect(rig.dispatched).toHaveLength(0);
      expect(await fault.raised()).toBeGreaterThan(0);
      expect(await receiptRows(id)).toEqual([]);
    } finally {
      await fault.remove();
    }
    const rig = rigOn();
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    expect(await receiptRows(id)).toHaveLength(1);
    expect(rig.dispatched).toHaveLength(1);
  });

  it("TC-REL-WHK-003-001 a COMMIT whose request is lost (drop_request): 503, no dispatch, nothing committed, and the resent Event creates the one Receipt and is dispatched", async () => {
    const id = nextEventId();
    const raw = bodyFor(id);
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_request" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      const rig = rigOn(lossy);
      await expectUnavailable(await rig.post(raw, headers(raw)));
      expect(proxy.didDrop()).toBe(true);
      expect(rig.dispatched).toHaveLength(0);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(await receiptRows(id)).toEqual([]);
    const rig = rigOn();
    expect((await rig.post(raw, headers(raw))).status).toBe(202);
    expect(await receiptRows(id)).toHaveLength(1);
    expect(rig.dispatched).toHaveLength(1);
  }, 60_000);

  it("TC-REL-WHK-003-001 a COMMIT whose acknowledgement is lost (drop_ack): 503 and no dispatch although the Receipt is committed, and the resent Event does not create a second row (it meets the committed RECEIVED Receipt updated within 8 seconds: 503 TEMPORARY_UNAVAILABLE, SPEC-110 section 32 step 9)", async () => {
    const id = nextEventId();
    const raw = bodyFor(id);
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      const rig = rigOn(lossy);
      await expectUnavailable(await rig.post(raw, headers(raw)));
      expect(proxy.didDrop()).toBe(true);
      expect(rig.dispatched).toHaveLength(0);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await receiptRows(id);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({ processing_state: "RECEIVED" });
    const rig = rigOn();
    const again = await errorOf(await rig.post(raw, headers(raw)));
    // The committed RECEIVED Receipt was updated within 8 seconds, so the resend is not dispatched yet; Stripe resends
    // again, and a delivery after 8 seconds takes it over (TC-PAY-WHK-008-002).
    expect(again.status).toBe(503);
    expect(again.error.code).toBe("TEMPORARY_UNAVAILABLE");
    expect(rig.dispatched).toHaveLength(0);
    expect(await receiptRows(id)).toEqual(committed);
  }, 60_000);
});

describe("TC-PAY-WHK-008-004 a Receipt whose updated_at is outside the years 0001-9999 keeps the answers of SPEC-110 section 32 steps 7-9, and only a FAILED_RETRYABLE one, which needs the value, is 500 (PAY-WHK-008, PAY-IDM-003, API-WHK-001, SPEC-110 §21, §32, real PostgreSQL 17)", () => {
  /** A first delivery creates the Receipt; the administrator then sets its state and its `updated_at`. */
  async function seeded(state: string, instant: string) {
    const id = nextEventId();
    const raw = bodyFor(id);
    expect((await rigOn().post(raw, headers(raw))).status).toBe(202);
    await admin.query(
      "UPDATE app.webhook_receipts SET processing_state = $2 WHERE stripe_event_id = $1",
      [id, state],
    );
    await setInstant(admin, "webhook_receipts.updated_at", id, instant);
    return { id, raw };
  }

  it.each(OUT_OF_RANGE_INSTANTS)(
    "TC-PAY-WHK-008-004 updated_at %s: PROCESSED, IGNORED and REVIEW_REQUIRED are 200 with no dispatch and an unchanged row",
    async (instant) => {
      for (const state of ["PROCESSED", "IGNORED", "REVIEW_REQUIRED"]) {
        const { id, raw } = await seeded(state, instant);
        const before = await receiptRows(id);
        const rig = rigOn();
        const response = await rig.post(raw, headers(raw));
        expect(response.status, state).toBe(200);
        expect(await response.json()).toEqual({
          data: {},
          meta: { request_id: expect.any(String) },
        });
        expect(rig.dispatched).toHaveLength(0);
        expect(await receiptRows(id)).toEqual(before);
      }
    },
  );

  it.each(["0044-03-15 12:00:00+00 BC", "0001-12-31 23:59:59.999999+00 BC", "-infinity"])(
    "TC-PAY-WHK-008-004 a RECEIVED Receipt at %s is taken over and dispatched with an in-range version of the row",
    async (instant) => {
      const { id, raw } = await seeded("RECEIVED", instant);
      const rig = rigOn();
      expect((await rig.post(raw, headers(raw))).status).toBe(202);
      expect(rig.dispatched).toHaveLength(1);
      expect(rig.dispatched[0]?.receipt).toEqual({
        stripeEventId: id,
        state: "RECEIVED",
        created: false,
        updatedAt: expect.stringMatching(VERSION),
      });
      expect(await isVersionOf(id, rig.dispatched[0]?.receipt.updatedAt)).toBe(true);
    },
  );

  it.each(["infinity", "10000-01-01 00:00:00+00"])(
    "TC-PAY-WHK-008-004 a RECEIVED Receipt at %s cannot be taken over: 503 TEMPORARY_UNAVAILABLE, no dispatch, the row unchanged",
    async (instant) => {
      const { id, raw } = await seeded("RECEIVED", instant);
      const before = await receiptRows(id);
      const rig = rigOn();
      const { status, error } = await errorOf(await rig.post(raw, headers(raw)));
      expect(status).toBe(503);
      expect(error.code).toBe("TEMPORARY_UNAVAILABLE");
      expect(rig.dispatched).toHaveLength(0);
      expect(await receiptRows(id)).toEqual(before);
    },
  );

  it.each(OUT_OF_RANGE_INSTANTS)(
    "TC-PAY-WHK-008-004 a FAILED_RETRYABLE Receipt at %s is 500 INTERNAL_ERROR without dispatch and without a write, and neither the Event ID nor 'out-of-range' is in the answer",
    async (instant) => {
      const { id, raw } = await seeded("FAILED_RETRYABLE", instant);
      const before = await receiptRows(id);
      const rig = rigOn();
      const response = await rig.post(raw, headers(raw));
      const requestId = response.headers.get("X-Request-Id");
      const { status, error, text } = await errorOf(response);
      expect(requestId).toBeTruthy();
      expect(error.request_id).toBe(requestId);
      expect(status).toBe(500);
      expect(error.code).toBe("INTERNAL_ERROR");
      expect(error.details).toBeNull();
      expect(text).not.toContain(id);
      expect(text).not.toContain("out-of-range");
      expect(rig.dispatched).toHaveLength(0);
      expect(await receiptRows(id)).toEqual(before);
      const logged = rig.lines.join("\n");
      expect(logged).not.toContain(raw);
      expect(logged).not.toContain(headers(raw)["Stripe-Signature"]);
    },
  );
});
