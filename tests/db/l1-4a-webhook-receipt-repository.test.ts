// PR-L1-4a C1 (G3 DB, real PostgreSQL 17): createWebhookReceiptRepository().resolve(), the one transaction that finds or
// creates the Receipt of a verified Stripe Event ID (SPEC-070 PAY-WHK-007 / PAY-WHK-008, SPEC-100 section 22 and DB-PAY-005
// for the unique Event ID, SEC-PAY-008, REL-WHK-002, DEV-DB-007, DEV-DB-010, DB-TXN-002). Plan 20261212-l1-4a, step C3b.
//
// The repository runs as app_api_runtime over verified TLS (the column privileges of migration 0016); every result is read
// back on the administrator connection (TST-CON "fresh connection"). Each case uses its own Event IDs and compares only the
// rows it owns. The input checks that must happen before the database is touched run against a counting fake pool (no
// connection is taken); everything else is real PostgreSQL. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it
// does not skip) without them. Synthetic data only. Written before the implementation: until
// packages/db/src/transactions/webhook-receipts.ts exists and is exported from packages/db/src/index.ts, every case fails
// because the function is missing.
//
// Not covered here (they wait for the specification PR, UCR proposal W-4): the takeover of a stale RECEIVED Receipt and the
// parallel-receipt case TC-PAY-IDM-003-001 of the intake. The repository itself never updates an existing row.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWebhookReceiptRepository,
  type ResolveWebhookReceiptInput,
} from "../../packages/db/src/index.ts";
import { runtimePool, warmPool } from "../harness/db/entry-purchase-fixtures.ts";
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

describe("TC-PAY-WHK-007-002 resolve() creates the Receipt of a new Event ID as RECEIVED and finds the existing one without changing it (PAY-WHK-007, PAY-WHK-008, REL-WHK-002, SEC-PAY-008, DEV-DB-007, DB-TXN-002, real PostgreSQL 17)", () => {
  it("TC-PAY-WHK-007-002 the first resolve is created with one RECEIVED row holding the input's columns, the second is existing / RECEIVED and neither the digest, the snapshot nor updated_at changes even when the second input differs", async () => {
    const id = eventId();
    const first = await repository().resolve(input(id));
    expect(first).toEqual({ status: "committed", value: { kind: "created" } });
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
      value: { kind: "existing", processingState: "RECEIVED" },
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
        value: { kind: "existing", processingState: state },
      });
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
    expect(result).toEqual({ status: "committed", value: { kind: "created" } });
    const stored = await admin.query(
      `SELECT r::text AS text FROM app.webhook_receipts r WHERE stripe_event_id = $1`,
      [id],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].text).not.toContain(MARKER);
  });
});
