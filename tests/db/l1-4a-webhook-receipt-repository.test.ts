// PR-L1-4a C1 (G3 DB, real PostgreSQL 17): createWebhookReceiptRepository().resolve(), the one transaction that finds or
// creates the Receipt of a verified Stripe Event ID (SPEC-070 PAY-WHK-007 / PAY-WHK-008, SPEC-100 section 22 and DB-PAY-005
// for the unique Event ID, SEC-PAY-008, REL-WHK-002, DEV-DB-007, DEV-DB-010, DB-TXN-002), and takeOver(), the one-statement
// takeover of a RECEIVED Receipt whose last update is more than 8 seconds old (SPEC-110 section 32 step 9, PAY-WHK-008,
// PAY-IDM-003; decided by PR #158). Plan 20261212-l1-4a, step C3b.
//
// The repository runs as app_api_runtime over verified TLS (the column privileges of migrations 0016 and 0017); every result is read
// back on the administrator connection (TST-CON "fresh connection"). Each case uses its own Event IDs and compares only the
// rows it owns. The input checks that must happen before the database is touched run against a counting fake pool (no
// connection is taken); everything else is real PostgreSQL. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it
// does not skip) without them. Synthetic data only. Written before the implementation: until
// packages/db/src/transactions/webhook-receipts.ts exists and is exported from packages/db/src/index.ts, every case fails
// because the function is missing.
//
// Both return the Receipt's `updated_at` as UTC text with all six fractional digits: the value the finalisation of
// SPEC-110 section 32 step 16 (PR-L1-4b) compares at PostgreSQL's precision. Each case checks it against the row with
// `updated_at = $token::timestamptz` on the administrator connection, and one case writes a known microsecond value
// first. resolve() never updates an existing row; takeOver() writes only `updated_at`. The parallel deliveries through
// the intake are TC-PAY-IDM-003-001 in l1-4a-stripe-webhook-intake-db.test.ts.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWebhookReceiptRepository,
  type ResolveWebhookReceiptInput,
} from "../../packages/db/src/index.ts";
import {
  runtimePool,
  settle,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-purchase-fixtures.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

let admin: Client;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  const ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 10);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const eventId = () => `evt_synthetic_4a_${randomUUID().replaceAll("-", "")}`;
const SNAPSHOT = {
  event_id: "evt_synthetic",
  event_type: "checkout.session.completed",
  event_created: 1_893_455_995,
  livemode: false,
  object_type: "checkout.session",
  object_id: "cs_test_synthetic0001",
  status: "complete",
  payment_status: "paid",
  amount_total: 1000,
  currency: "jpy",
} as const;
const digest = (fill: number) => new Uint8Array(32).fill(fill);
function input(
  id: string,
  overrides: Partial<ResolveWebhookReceiptInput> = {},
): ResolveWebhookReceiptInput {
  return {
    stripeEventId: id,
    eventType: "checkout.session.completed",
    stripeObjectId: "cs_test_synthetic0001",
    stripeAccountId: null,
    livemode: false,
    payloadSha256: digest(1),
    canonicalSnapshot: { ...SNAPSHOT, event_id: id },
    ...overrides,
  };
}
const repository = (on: Pool = pool) => createWebhookReceiptRepository(on);
const rowOf = async (id: string) =>
  (
    await admin.query(
      `SELECT to_jsonb(r) - 'id' AS row FROM app.webhook_receipts r WHERE stripe_event_id = $1`,
      [id],
    )
  ).rows.map((r) => r.row as Record<string, unknown>);
const countFor = async (id: string) => (await rowOf(id)).length;
/** The repository's format of `updated_at`: UTC, six fractional digits. */
const VERSION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** True when the token names exactly the row's `updated_at` (compared at PostgreSQL's microsecond precision). */
const isVersionOf = async (id: string, token: unknown): Promise<boolean> => {
  expect(token, "updatedAt").toMatch(VERSION);
  const { rows } = await admin.query(
    "SELECT updated_at = $2::timestamptz AS same FROM app.webhook_receipts WHERE stripe_event_id = $1",
    [id, token],
  );
  expect(rows, `one Receipt for ${id}`).toHaveLength(1);
  return rows[0].same as boolean;
};
const versionOf = (result: unknown): string =>
  (result as { value: { updatedAt: string } }).value.updatedAt;
/** Sets the Receipt's state and `updated_at` on the administrator connection (an Event received some time ago). */
const age = async (id: string, state: string, updatedAt: string) =>
  await admin.query(
    "UPDATE app.webhook_receipts SET processing_state = $2, updated_at = $3::timestamptz WHERE stripe_event_id = $1",
    [id, state, updatedAt],
  );
const secondsAgo = async (seconds: number): Promise<string> =>
  (
    await admin.query(
      "SELECT to_char((clock_timestamp() - make_interval(secs => $1)) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at",
      [seconds],
    )
  ).rows[0].at as string;

describe("TC-PAY-WHK-007-002 resolve() creates the Receipt of a new Event ID as RECEIVED and finds the existing one without changing it (PAY-WHK-007, PAY-WHK-008, REL-WHK-002, SEC-PAY-008, DEV-DB-007, DB-TXN-002, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-007-002 the first resolve is created with one RECEIVED row holding the input's columns, the second is existing / RECEIVED and neither the digest, the snapshot nor updated_at changes even when the second input differs", async () => {
    const id = eventId();
    const first = await repository().resolve(input(id));
    expect(first).toEqual({
      status: "committed",
      value: { kind: "created", updatedAt: expect.stringMatching(VERSION) },
    });
    expect(await isVersionOf(id, versionOf(first))).toBe(true);
    const [created] = await rowOf(id);
    expect(created).toMatchObject({
      stripe_event_id: id,
      event_type: "checkout.session.completed",
      stripe_object_id: "cs_test_synthetic0001",
      stripe_account_id: null,
      livemode: false,
      processing_state: "RECEIVED",
      processed_at: null,
      last_error_code: null,
      canonical_snapshot: { ...SNAPSHOT, event_id: id },
    });
    expect(created?.payload_sha256).toBe(`\\x${Buffer.from(digest(1)).toString("hex")}`);

    const second = await repository().resolve(
      input(id, {
        payloadSha256: digest(2),
        eventType: "checkout.session.expired",
        stripeObjectId: "cs_test_synthetic9999",
        stripeAccountId: "acct_synthetic0001",
        livemode: true,
        canonicalSnapshot: { ...SNAPSHOT, event_id: id, status: "expired" },
      }),
    );
    expect(second).toEqual({
      status: "committed",
      value: { kind: "existing", processingState: "RECEIVED", updatedAt: versionOf(first) },
    });
    expect(await rowOf(id)).toEqual([created]);
  });

  it.each(["PROCESSED", "IGNORED", "FAILED_RETRYABLE", "REVIEW_REQUIRED"] as const)(
    "TC-PAY-WHK-007-002 a Receipt that is %s is existing with that state and is left as it is",
    async (state) => {
      const id = eventId();
      expect(await repository().resolve(input(id))).toMatchObject({ value: { kind: "created" } });
      await admin.query(
        "UPDATE app.webhook_receipts SET processing_state = $2 WHERE stripe_event_id = $1",
        [id, state],
      );
      const before = await rowOf(id);
      const again = await repository().resolve(input(id, { payloadSha256: digest(3) }));
      expect(again).toEqual({
        status: "committed",
        value: { kind: "existing", processingState: state, updatedAt: expect.any(String) },
      });
      expect(await isVersionOf(id, versionOf(again))).toBe(true);
      expect(await rowOf(id)).toEqual(before);
    },
  );

  it("TC-PAY-WHK-007-002 a Receipt may carry an account ID and a null object ID, and the account is stored as given", async () => {
    const id = eventId();
    await repository().resolve(
      input(id, { stripeObjectId: null, stripeAccountId: "acct_synthetic0001" }),
    );
    expect((await rowOf(id))[0]).toMatchObject({
      stripe_object_id: null,
      stripe_account_id: "acct_synthetic0001",
    });
  });

  it("TC-PAY-WHK-007-002 eight resolves of the same Event ID at once give exactly one created and seven existing, one row, and no 23505 reaches the caller (the unique index is the arbiter: uq_webhook_receipts_stripe_event_id)", async () => {
    const id = eventId();
    await warmPool(pool, 8);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, n) =>
        repository().resolve(input(id, { payloadSha256: digest(10 + n) })),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill("fulfilled"));
    const values = results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as {
      status: string;
      value: { kind: string; processingState?: string };
    }[];
    expect(values.every((v) => v.status === "committed")).toBe(true);
    expect(values.filter((v) => v.value.kind === "created")).toHaveLength(1);
    const existing = values.filter((v) => v.value.kind === "existing");
    expect(existing).toHaveLength(7);
    expect(existing.every((v) => v.value.processingState === "RECEIVED")).toBe(true);
    expect(await countFor(id)).toBe(1);
  });

  it("TC-PAY-WHK-007-002 the Event ID is unique across the table: resolving many distinct IDs creates one row each", async () => {
    const ids = Array.from({ length: 5 }, eventId);
    const results = await Promise.all(ids.map((id) => repository().resolve(input(id))));
    expect(results.every((r) => r.status === "committed" && r.value.kind === "created")).toBe(true);
    const counted = await admin.query(
      "SELECT count(*)::int AS n FROM app.webhook_receipts WHERE stripe_event_id = ANY($1)",
      [ids],
    );
    expect(counted.rows[0].n).toBe(5);
  });
});

describe("TC-PAY-WHK-007-002 resolve() checks its whole input before the database is touched, and says which field was wrong without echoing its value (DEV-DB-007, DEV-API-009, SEC-ERR-003)", () => {
  const MARKER = "private-marker-4a";
  const bad: [string, Partial<ResolveWebhookReceiptInput>][] = [
    ["an Event ID without the evt_ prefix", { stripeEventId: `x_${MARKER}` }],
    ["an Event ID with a character outside the set", { stripeEventId: `evt_${MARKER}-bad value` }],
    ["an empty evt_ Event ID", { stripeEventId: "evt_" }],
    ["an Event ID over 255 characters", { stripeEventId: `evt_${"a".repeat(260)}` }],
    ["an event type in upper case", { eventType: `Checkout.${MARKER}` }],
    ["an event type that is too short", { eventType: "a" }],
    ["an event type over 128 characters", { eventType: `a${".b".repeat(80)}` }],
    ["an object ID without a type prefix", { stripeObjectId: MARKER }],
    ["an object ID over 255 characters", { stripeObjectId: `cs_${"a".repeat(260)}` }],
    ["an account ID without the acct_ prefix", { stripeAccountId: `x_${MARKER}` }],
    ["an account ID that is the empty string", { stripeAccountId: "" }],
    ["a livemode that is not a boolean", { livemode: "false" as unknown as boolean }],
    ["a digest of 31 bytes", { payloadSha256: new Uint8Array(31) }],
    ["a digest of 33 bytes", { payloadSha256: new Uint8Array(33) }],
    ["a digest that is a string", { payloadSha256: MARKER as unknown as Uint8Array }],
    [
      "a snapshot with a key outside the allowlist",
      { canonicalSnapshot: { ...SNAPSHOT, [`raw_${MARKER}`]: "x" } as never },
    ],
    [
      "a snapshot with a metadata key",
      { canonicalSnapshot: { ...SNAPSHOT, metadata: { order_ref: MARKER } } as never },
    ],
    ["a snapshot that is not an object", { canonicalSnapshot: MARKER as never }],
    ["a snapshot that is null", { canonicalSnapshot: null as never }],
  ];

  it.each(bad)(
    "TC-PAY-WHK-007-002 %s is refused with an Error before any connection is taken, and the message does not contain the value",
    async (_name, overrides) => {
      const fake = createFakePool();
      const attempt = repository(fake.pool).resolve(input(eventId(), overrides));
      await expect(attempt).rejects.toBeInstanceOf(Error);
      const error: unknown = await attempt.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(MARKER);
      expect(fake.connectAttempts()).toBe(0);
      expect(fake.clients).toHaveLength(0);
    },
  );

  it("TC-PAY-WHK-007-002 a valid input does take a connection, so the refusals above are the input checks and not an unusable fake", async () => {
    const fake = createFakePool();
    await repository(fake.pool)
      .resolve(input(eventId()))
      .catch(() => undefined);
    expect(fake.connectAttempts()).toBeGreaterThan(0);
  });

  it("TC-PAY-WHK-007-002 the input type has no place for a raw body: the repository reads the fields it needs and nothing else", async () => {
    const id = eventId();
    const withRaw = {
      ...input(id),
      rawBody: `{"id":"${id}","secret":"${MARKER}"}`,
    } as ResolveWebhookReceiptInput;
    const result = await repository().resolve(withRaw);
    expect(result).toMatchObject({ status: "committed", value: { kind: "created" } });
    const stored = await admin.query(
      `SELECT r::text AS text FROM app.webhook_receipts r WHERE stripe_event_id = $1`,
      [id],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].text).not.toContain(MARKER);
  });
});

describe("TC-PAY-WHK-008-002 takeOver() moves a RECEIVED Receipt to this request only when its last update is more than 8 seconds old, in one conditional UPDATE of updated_at, and both methods report updated_at at microsecond precision (SPEC-110 section 32 steps 9 and 16, PAY-WHK-008, PAY-IDM-003, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-008-002 a Receipt created just now (RECEIVED, updated within 8 seconds) is not taken over and is left exactly as it is", async () => {
    const id = eventId();
    await repository().resolve(input(id));
    const before = await rowOf(id);
    expect(await repository().takeOver(id)).toEqual({
      status: "committed",
      value: { kind: "not_taken_over" },
    });
    expect(await rowOf(id)).toEqual(before);
  });

  it("TC-PAY-WHK-008-002 a RECEIVED Receipt last updated 6 seconds ago is not taken over and is left as it is", async () => {
    const id = eventId();
    await repository().resolve(input(id));
    await age(id, "RECEIVED", await secondsAgo(6));
    const before = await rowOf(id);
    expect(await repository().takeOver(id)).toEqual({
      status: "committed",
      value: { kind: "not_taken_over" },
    });
    expect(await rowOf(id)).toEqual(before);
  });

  it("TC-PAY-WHK-008-002 a RECEIVED Receipt last updated 9 seconds ago is taken over once: updated_at moves to the statement's time and is what takeOver returned, the state stays RECEIVED, no other column changes, and an immediate second takeover updates no row", async () => {
    const id = eventId();
    await repository().resolve(input(id));
    await age(id, "RECEIVED", await secondsAgo(9));
    const [before] = await rowOf(id);
    const taken = await repository().takeOver(id);
    expect(taken).toEqual({
      status: "committed",
      value: { kind: "taken_over", updatedAt: expect.stringMatching(VERSION) },
    });
    expect(await isVersionOf(id, versionOf(taken))).toBe(true);
    const [after] = await rowOf(id);
    expect(after?.updated_at).not.toEqual(before?.updated_at);
    const { updated_at: _a, ...restAfter } = after as Record<string, unknown>;
    const { updated_at: _b, ...restBefore } = before as Record<string, unknown>;
    expect(restAfter).toEqual(restBefore);
    expect(after?.processing_state).toBe("RECEIVED");
    const fresh = await admin.query(
      "SELECT updated_at > clock_timestamp() - interval '8 seconds' AS fresh FROM app.webhook_receipts WHERE stripe_event_id = $1",
      [id],
    );
    expect(fresh.rows[0].fresh).toBe(true);

    expect(await repository().takeOver(id)).toEqual({
      status: "committed",
      value: { kind: "not_taken_over" },
    });
    expect(await rowOf(id)).toEqual([after]);
  });

  it.each(["PROCESSED", "IGNORED", "FAILED_RETRYABLE", "REVIEW_REQUIRED"] as const)(
    "TC-PAY-WHK-008-002 a %s Receipt is never taken over, however old its last update, and is left as it is",
    async (state) => {
      const id = eventId();
      await repository().resolve(input(id));
      await age(id, state, await secondsAgo(3600));
      const before = await rowOf(id);
      expect(await repository().takeOver(id)).toEqual({
        status: "committed",
        value: { kind: "not_taken_over" },
      });
      expect(await rowOf(id)).toEqual(before);
    },
  );

  it("TC-PAY-WHK-008-002 an Event ID without a Receipt is not taken over and no row is created", async () => {
    const id = eventId();
    expect(await repository().takeOver(id)).toEqual({
      status: "committed",
      value: { kind: "not_taken_over" },
    });
    expect(await countFor(id)).toBe(0);
  });

  it("TC-PAY-WHK-008-002 updated_at is reported with all six fractional digits, not rounded to milliseconds: a Receipt whose updated_at is ...50.123457 is read back as exactly that by resolve()", async () => {
    const id = eventId();
    await repository().resolve(input(id));
    await age(id, "FAILED_RETRYABLE", "2029-12-31T23:59:50.123457Z");
    const read = await repository().resolve(input(id));
    expect(read).toEqual({
      status: "committed",
      value: {
        kind: "existing",
        processingState: "FAILED_RETRYABLE",
        updatedAt: "2029-12-31T23:59:50.123457Z",
      },
    });
    // A token rounded to milliseconds would not name the row (SPEC-110 section 32 step 16).
    expect(await isVersionOf(id, "2029-12-31T23:59:50.123000Z")).toBe(false);
    expect(await isVersionOf(id, versionOf(read))).toBe(true);
  });

  it("TC-PAY-WHK-008-002 eight takeovers of the same stale Receipt queued behind a row lock: exactly one is taken_over and seven are not_taken_over, and updated_at is the one the winner returned (the condition is evaluated again on the updated row)", async () => {
    const id = eventId();
    await repository().resolve(input(id));
    await age(id, "RECEIVED", await secondsAgo(30));
    const racePool = runtimePool(url as string, await readFile(caPath as string, "utf8"), 8, {
      lockMs: 5000,
      applicationName: "r39x/test/api-takeover-race",
    });
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await warmPool(racePool, 8);
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM app.webhook_receipts WHERE stripe_event_id = $1 FOR UPDATE",
        [id],
      );
      const attempts = Array.from({ length: 8 }, () =>
        settle(createWebhookReceiptRepository(racePool).takeOver(id)),
      );
      // TST-CON-001: PostgreSQL reports the eight waiting backends before the lock is released.
      expect(await untilBlocked(admin, 8)).toHaveLength(8);
      await holder.query("COMMIT");
      const results = await Promise.all(attempts);
      expect(results.every((r) => r.settled === "value")).toBe(true);
      const values = results.map(
        (r) =>
          (r as { value: { status: string; value: { kind: string; updatedAt?: string } } }).value,
      );
      expect(values.every((v) => v.status === "committed")).toBe(true);
      const winners = values.filter((v) => v.value.kind === "taken_over");
      expect(winners).toHaveLength(1);
      expect(values.filter((v) => v.value.kind === "not_taken_over")).toHaveLength(7);
      expect(await isVersionOf(id, winners[0]?.value.updatedAt)).toBe(true);
      expect((await rowOf(id))[0]?.processing_state).toBe("RECEIVED");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await racePool.end();
    }
  });

  it("TC-PAY-WHK-008-002 an Event ID outside the format is refused with an Error before any connection is taken, and the message does not contain the value", async () => {
    const MARKER = "private-marker-4a-takeover";
    for (const bad of [
      `x_${MARKER}`,
      "evt_",
      `evt_${MARKER}-bad value`,
      `evt_${"a".repeat(260)}`,
    ]) {
      const fake = createFakePool();
      const attempt = repository(fake.pool).takeOver(bad);
      const error: unknown = await attempt.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, bad).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(MARKER);
      expect(fake.connectAttempts()).toBe(0);
    }
  });
});
