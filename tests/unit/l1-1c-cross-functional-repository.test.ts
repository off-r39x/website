import {
  type NotificationEnqueueInput,
  notificationBusinessCauseKey,
} from "@off-r39x/application/notification";
import type { ReviewCaseOpenInput } from "@off-r39x/application/review-case";
import { describe, expect, it } from "vitest";

// PR-L1-1c C1: what the two repository functions send and return, on a recording stand-in for the caller's
// transaction client. It proves the SQL parameters, the result shapes and what never leaves the functions
// (DB-XFN-004, DEV-TS-005); it is NOT evidence of PostgreSQL behaviour (TST-DB-001): the UNIQUE convergence, the
// constraint checks and the two-connection races are tests/db/l1-1c-cross-functional.test.ts on real PostgreSQL 17.
// The module is read through a string-keyed record so that this file type-checks before the functions exist (C1 is
// committed as a failing test). All values are synthetic. The reselects are Drizzle builder statements and the INSERTs
// are `sql` templates over the table declarations' identifiers (DEV-DB-004 exceptions for the column grants), all sent
// as node-postgres receives them from drizzle-orm, so the stand-in answers that way: a query config with rowMode
// "array" and the bound values, rows as arrays in select-list order.

type QueryArgument = string | { text: string; rowMode?: string };
type Call = { text: string; normalized: string; rowMode: string | undefined; values: unknown[] };
type Reply = { rows: unknown[][] } | Error;

interface Recorder {
  client: { query(query: QueryArgument, values?: unknown[]): Promise<unknown> };
  calls: Call[];
}

/** Lower case, no identifier quotes, single spaces: compares statements, not drizzle's formatting. */
function normalize(text: string): string {
  return text.replaceAll('"', "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** A stand-in that answers each query with the next reply, in order. */
function recorder(replies: Reply[]): Recorder {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      async query(query: QueryArgument, values: unknown[] = []) {
        const text = typeof query === "string" ? query : query.text;
        const rowMode = typeof query === "string" ? undefined : query.rowMode;
        calls.push({ text, normalized: normalize(text), rowMode, values });
        const reply = replies.shift();
        if (reply === undefined) throw new Error("unexpected extra query");
        if (reply instanceof Error) throw reply;
        return { rows: reply.rows, rowCount: reply.rows.length };
      },
    },
  };
}

/** The bound values as text, as node-postgres sends them (bigint and numbers by toString). */
const sent = (call: Call | undefined) =>
  (call?.values ?? []).map((value) => (value === null ? null : String(value)));

type Enqueue = (tx: unknown, input: unknown) => Promise<Record<string, unknown>>;
type Open = (tx: unknown, input: unknown) => Promise<Record<string, unknown>>;

async function load(): Promise<{ enqueue: Enqueue; open: Open }> {
  const db = (await import("../../packages/db/src/index.ts")) as unknown as Record<string, unknown>;
  expect(typeof db.enqueueNotificationRequest, "enqueueNotificationRequest is exported").toBe(
    "function",
  );
  expect(typeof db.openConsistencyReviewCase, "openConsistencyReviewCase is exported").toBe(
    "function",
  );
  return {
    enqueue: db.enqueueNotificationRequest as Enqueue,
    open: db.openConsistencyReviewCase as Open,
  };
}

const ORDER_REF = "00000000-0000-4000-8000-00000000c101";
const AUTH_SUBJECT = "0190a5f2-7c3e-7000-8000-00000000c102";
const CASE_REF = "00000000-0000-4000-8000-00000000c103";
const AUTH_REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";

const entryInput = (overrides: Record<string, unknown> = {}) =>
  ({
    notificationType: "ENTRY_PURCHASE_CONFIRMED",
    recipientProfileId: 11n,
    sourceOrderId: 12n,
    sourceReservationId: null,
    renderContext: {
      event_name: "合成イベント",
      order_ref: ORDER_REF,
      confirmed_at: "2030-01-01T03:00:00.000Z",
      total: { amount: "2000", currency: "JPY" },
      entry_items: [{ offering_name: "合成入場券", quantity: 2 }],
    },
    ...overrides,
  }) as unknown as NotificationEnqueueInput;

const RESERVATION_REF = "00000000-0000-4000-8000-00000000c104";

/** KARAOKE_RESERVATION_CONFIRMED: both sources are set (SPEC-120 section 11). */
const karaokeConfirmedInput = () =>
  ({
    notificationType: "KARAOKE_RESERVATION_CONFIRMED",
    recipientProfileId: 11n,
    sourceOrderId: 12n,
    sourceReservationId: 13n,
    renderContext: {
      event_name: "合成イベント",
      order_ref: ORDER_REF,
      reservation_ref: RESERVATION_REF,
      confirmed_at: "2030-01-01T03:00:00.000Z",
      usage_start: "2030-01-01T05:00:00.000Z",
      usage_end: "2030-01-01T05:15:00.000Z",
      total: { amount: "500", currency: "JPY" },
      slot_display_name: null,
    },
  }) as unknown as NotificationEnqueueInput;

/** KARAOKE_RESERVATION_CANCELED without an Order: the Reservation is the only source (SPEC-120 section 13). */
const karaokeCanceledInput = () =>
  ({
    notificationType: "KARAOKE_RESERVATION_CANCELED",
    recipientProfileId: 11n,
    sourceOrderId: null,
    sourceReservationId: 13n,
    renderContext: {
      event_name: "合成イベント",
      reservation_ref: RESERVATION_REF,
      canceled_at: "2030-01-01T04:00:00.000Z",
      usage_start: "2030-01-01T05:00:00.000Z",
      usage_end: "2030-01-01T05:15:00.000Z",
      cancellation_reason_label: null,
    },
  }) as unknown as NotificationEnqueueInput;

const authInput = (epoch = 1) =>
  ({ reasonCode: AUTH_REASON, authSubject: AUTH_SUBJECT, epoch }) as unknown as ReviewCaseOpenInput;

describe("TC-DB-XFN-001-004 enqueueNotificationRequest writes one PENDING row keyed by the Business Cause on the caller's transaction (DB-XFN-001, EML-GEN-003)", () => {
  it("TC-DB-XFN-001-004 a new Business Cause is one INSERT ... ON CONFLICT DO NOTHING with the derived key, PENDING and the context as JSON, and an Entry cause binds no Reservation source; the result is created", async () => {
    const { enqueue } = await load();
    const input = entryInput();
    const key = notificationBusinessCauseKey(input);
    const tx = recorder([{ rows: [[key]] }]);
    expect(await enqueue(tx.client, input)).toEqual({ status: "created", businessCauseKey: key });
    expect(tx.calls).toHaveLength(1);
    const [insert] = tx.calls;
    expect(insert?.normalized).toMatch(/^insert into app\.notification_requests\b/);
    expect(insert?.normalized).toMatch(/on conflict \(business_cause_key\) do nothing/);
    expect(insert?.normalized).not.toMatch(/\b(begin|commit|rollback|savepoint)\b/);
    // A NULL source is not written at all (app_api_runtime holds no INSERT on source_reservation_id, migration 0020),
    // so the Entry cause binds six values and no null.
    expect(sent(insert)).toEqual([
      key,
      "ENTRY_PURCHASE_CONFIRMED",
      "11",
      "12",
      "PENDING",
      expect.any(String),
    ]);
    expect(insert?.normalized).not.toMatch(/source_reservation_id/);
    const json = insert?.values.find((v) => typeof v === "string" && v.startsWith("{"));
    expect(JSON.parse(json as string)).toEqual(input.renderContext);
  });

  it("TC-DB-XFN-001-004 a Reservation source is written only when it is set, and an Order source only when it is set", async () => {
    const { enqueue } = await load();
    const confirmed = karaokeConfirmedInput();
    const confirmedKey = notificationBusinessCauseKey(confirmed);
    const both = recorder([{ rows: [[confirmedKey]] }]);
    expect(await enqueue(both.client, confirmed)).toEqual({
      status: "created",
      businessCauseKey: confirmedKey,
    });
    expect(sent(both.calls[0])).toEqual([
      confirmedKey,
      "KARAOKE_RESERVATION_CONFIRMED",
      "11",
      "12",
      "13",
      "PENDING",
      expect.any(String),
    ]);
    const canceled = karaokeCanceledInput();
    const canceledKey = notificationBusinessCauseKey(canceled);
    const reservationOnly = recorder([{ rows: [[canceledKey]] }]);
    expect(await enqueue(reservationOnly.client, canceled)).toEqual({
      status: "created",
      businessCauseKey: canceledKey,
    });
    expect(sent(reservationOnly.calls[0])).toEqual([
      canceledKey,
      "KARAOKE_RESERVATION_CANCELED",
      "11",
      "13",
      "PENDING",
      expect.any(String),
    ]);
    expect(reservationOnly.calls[0]?.normalized).not.toMatch(/source_order_id/);
  });

  it("TC-DB-XFN-001-004 an existing Business Cause is reselected by a separate statement; the same content is existing and a different one is conflict", async () => {
    const { enqueue } = await load();
    const input = entryInput();
    const key = notificationBusinessCauseKey(input);
    for (const [same, status] of [
      [true, "existing"],
      [false, "conflict"],
    ] as const) {
      const tx = recorder([{ rows: [] }, { rows: [[same]] }]);
      expect(await enqueue(tx.client, input)).toEqual({ status, businessCauseKey: key });
      expect(tx.calls).toHaveLength(2);
      expect(tx.calls[1]?.normalized).toMatch(/^select\b/);
      expect(tx.calls[1]?.normalized).toMatch(/ from app\.notification_requests where /);
      expect(tx.calls[1]?.normalized).not.toMatch(/\b(update|insert|delete)\b/);
      expect(sent(tx.calls[1])).toContain(key);
    }
  });

  it("TC-DB-XFN-001-004 a reselect that finds no row is an error, never a second INSERT", async () => {
    const { enqueue } = await load();
    const tx = recorder([{ rows: [] }, { rows: [] }]);
    await expect(enqueue(tx.client, entryInput())).rejects.toThrow(/notification request/i);
    expect(tx.calls).toHaveLength(2);
  });

  it("TC-DB-XFN-001-004 a PostgreSQL error is rethrown unchanged, for transaction() to classify by SQLSTATE", async () => {
    const { enqueue } = await load();
    const failure = Object.assign(new Error("synthetic"), { code: "40P01" });
    const tx = recorder([failure]);
    await expect(enqueue(tx.client, entryInput())).rejects.toBe(failure);
  });
});

describe("TC-DB-XFN-004-001 nothing internal leaves the two functions (DB-XFN-004, DEV-TS-005)", () => {
  it("TC-DB-XFN-004-001 enqueue results carry the status and the Business Cause key only, never an Internal ID", async () => {
    const { enqueue } = await load();
    const tx = recorder([{ rows: [["00000000-0000-5000-8000-000000000000"]] }]);
    const result = await enqueue(tx.client, entryInput());
    expect(Object.keys(result).sort()).toEqual(["businessCauseKey", "status"]);
  });

  it("TC-DB-XFN-004-001 an invalid enqueue input is refused before any query, and the message names no value", async () => {
    const { enqueue } = await load();
    const secret = "user@example.com";
    for (const input of [
      entryInput({
        renderContext: { ...entryInput().renderContext, recipient_email: secret },
      }),
      entryInput({ recipientProfileId: secret }),
      entryInput({ notificationType: "UNKNOWN" }),
      entryInput({ sourceOrderId: null }),
      null,
    ]) {
      const tx = recorder([]);
      const error = await enqueue(tx.client, input).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error, "refused").toBeInstanceOf(Error);
      expect(error?.message).not.toContain(secret);
      expect(error?.message).not.toContain("UNKNOWN");
      expect(tx.calls).toEqual([]);
    }
  });

  it("TC-DB-XFN-004-001 open results carry the status, the Case Public Reference and resolved only; never the Auth Subject, the dedupe key or an Internal ID", async () => {
    const { open } = await load();
    const cases: [Reply[], Record<string, unknown>][] = [
      [[{ rows: [[CASE_REF]] }], { status: "opened", caseRef: CASE_REF, resolved: false }],
      [
        [{ rows: [] }, { rows: [[CASE_REF, true]] }],
        { status: "existing", caseRef: CASE_REF, resolved: true },
      ],
      [
        [{ rows: [] }, { rows: [[CASE_REF, false]] }],
        { status: "existing", caseRef: CASE_REF, resolved: false },
      ],
    ];
    for (const [replies, expected] of cases) {
      const tx = recorder(replies);
      const result = await open(tx.client, authInput());
      expect(result).toEqual(expected);
      expect(JSON.stringify(result)).not.toContain(AUTH_SUBJECT);
      expect(JSON.stringify(result)).not.toContain("r150:");
    }
  });

  it("TC-DB-XFN-004-001 an invalid open input is refused before any query, and the message names neither the Auth Subject nor a dedupe key", async () => {
    const { open } = await load();
    for (const input of [
      { ...authInput(), authSubject: AUTH_SUBJECT.toUpperCase() },
      { ...authInput(), epoch: 0 },
      { ...authInput(), dedupeKey: `r150:${AUTH_REASON}:auth_subject:${AUTH_SUBJECT}:epoch-1` },
      { reasonCode: AUTH_REASON, targets: { orderId: 1n }, details: {} },
      undefined,
    ]) {
      const tx = recorder([]);
      const error = await open(tx.client, input).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error, "refused").toBeInstanceOf(Error);
      expect(error?.message).not.toContain(AUTH_SUBJECT);
      expect(error?.message).not.toContain(AUTH_SUBJECT.toUpperCase());
      expect(error?.message).not.toContain("r150:");
      expect(tx.calls).toEqual([]);
    }
  });
});

describe("TC-REL-REC-016-001 openConsistencyReviewCase opens only the AUTH reason, keyed by REL-REC-016 (plan U-1)", () => {
  it("TC-REL-REC-016-001 the dedupe key is r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:<subject>:epoch-<n> in decimal without leading zeros", async () => {
    const { open } = await load();
    for (const epoch of [1, 2, 10, 12345]) {
      const tx = recorder([{ rows: [[CASE_REF]] }]);
      await open(tx.client, authInput(epoch));
      expect(tx.calls).toHaveLength(1);
      const [insert] = tx.calls;
      expect(insert?.normalized).toMatch(/^insert into app\.consistency_review_cases\b/);
      expect(insert?.normalized).toMatch(/on conflict \(dedupe_key\) do nothing/);
      expect(insert?.normalized).not.toMatch(/\b(begin|commit|rollback|savepoint)\b/);
      // REL-AUTH-009: only the dedupe key, the reason and the Auth Subject are bound; details keep the default {}
      // and no target FK is written.
      expect(sent(insert)).toEqual([
        `r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:${AUTH_SUBJECT}:epoch-${epoch}`,
        AUTH_REASON,
        AUTH_SUBJECT,
      ]);
    }
  });

  it("TC-REL-REC-016-001 an existing Case is reselected by the dedupe key in a separate statement", async () => {
    const { open } = await load();
    const tx = recorder([{ rows: [] }, { rows: [[CASE_REF, false]] }]);
    await open(tx.client, authInput(4));
    expect(tx.calls[1]?.normalized).toMatch(/^select\b/);
    expect(tx.calls[1]?.normalized).toMatch(/ from app\.consistency_review_cases where /);
    expect(sent(tx.calls[1])).toEqual([
      `r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:${AUTH_SUBJECT}:epoch-4`,
    ]);
  });

  it("TC-REL-REC-016-001 every other reason is refused before any query until UCR-150-004 defines its dedupe key", async () => {
    const { open } = await load();
    const input = {
      reasonCode: "PAY_BINDING_INCONSISTENT",
      targets: { orderId: 1n },
      details: {},
    } as ReviewCaseOpenInput;
    const tx = recorder([]);
    await expect(open(tx.client, input)).rejects.toThrow(/dedupe key/i);
    expect(tx.calls).toEqual([]);
  });

  it("TC-REL-REC-016-001 a PostgreSQL error is rethrown unchanged", async () => {
    const { open } = await load();
    const failure = Object.assign(new Error("synthetic"), { code: "55P03" });
    const tx = recorder([failure]);
    await expect(open(tx.client, authInput())).rejects.toBe(failure);
  });
});

// PR #100 review (DEV-DB-004): the reselect of each function is a Drizzle builder statement over the table declarations
// of packages/db/src/schema/cross-functional.ts; only its comparison expressions are SQL fragments, with every value
// bound. Both INSERTs are DEV-DB-004 exceptions: drizzle-orm lists every column of an INSERT, with `default` for those
// it does not set (and NULL for a null value), and PostgreSQL asks for the INSERT privilege of each listed column, while
// app_api_runtime holds INSERT on a few columns only. PR #174 review: the Notification Request INSERT is therefore an
// `sql` template over the declaration's identifiers naming the five columns always written (migration 0020) and a
// source column only when its value is set; every value is bound, and all statements go in array row mode.
const ENQUEUE_INSERT_TAIL =
  "on conflict (business_cause_key) do nothing returning business_cause_key";
const ENQUEUE_INSERT_ENTRY = `insert into app.notification_requests (business_cause_key, notification_type, recipient_profile_id, source_order_id, state, render_context) values ($1, $2, $3::bigint, $4::bigint, $5, $6::jsonb) ${ENQUEUE_INSERT_TAIL}`;
const ENQUEUE_INSERT_BOTH_SOURCES = `insert into app.notification_requests (business_cause_key, notification_type, recipient_profile_id, source_order_id, source_reservation_id, state, render_context) values ($1, $2, $3::bigint, $4::bigint, $5::bigint, $6, $7::jsonb) ${ENQUEUE_INSERT_TAIL}`;
const ENQUEUE_INSERT_RESERVATION_ONLY = `insert into app.notification_requests (business_cause_key, notification_type, recipient_profile_id, source_reservation_id, state, render_context) values ($1, $2, $3::bigint, $4::bigint, $5, $6::jsonb) ${ENQUEUE_INSERT_TAIL}`;
const column = (table: string, name: string) => `(?:(?:app\\.)?${table}\\.)?${name}`;
const nr = (name: string) => column("notification_requests", name);
const ENQUEUE_RESELECT = new RegExp(
  `^select \\(${nr("notification_type")} = \\$1 and ${nr("recipient_profile_id")} = \\$2 and ${nr("source_order_id")} is not distinct from \\$3::bigint and ${nr("source_reservation_id")} is not distinct from \\$4::bigint and ${nr("render_context")} = \\$5::jsonb\\) from app\\.notification_requests where ${nr("business_cause_key")} = \\$6$`,
);
// PR-L2-1d (decision after C1): migration 0012 grants app_api_runtime INSERT on these three columns only, and
// PostgreSQL also requires the privilege for a column written as DEFAULT, so the INSERT names the three columns and
// nothing else (DEV-DB-004 exception, as claimTransportIdempotency does for the column grant of 0005).
const OPEN_INSERT =
  "insert into app.consistency_review_cases (dedupe_key, reason_code, auth_subject) values ($1, $2, $3) on conflict (dedupe_key) do nothing returning public_ref";
const crc = (name: string) => column("consistency_review_cases", name);
const OPEN_RESELECT = new RegExp(
  `^select ${crc("public_ref")}, \\(?${crc("resolved_at")} is not null\\)? from app\\.consistency_review_cases where ${crc("dedupe_key")} = \\$1$`,
);

describe("TC-DB-XFN-001-005 enqueueNotificationRequest names only the written columns in its INSERT (DEV-DB-004 exception for the column grants of migration 0020) and builds the reselect from the Drizzle table declaration (DEV-DB-004, DB-XFN-001)", () => {
  it("TC-DB-XFN-001-005 the INSERT names the key, the type, the recipient, the state, the context and each source that is set, binds exactly those values and is sent in array row mode", async () => {
    const { enqueue } = await load();
    for (const [input, statement] of [
      [entryInput(), ENQUEUE_INSERT_ENTRY],
      [karaokeConfirmedInput(), ENQUEUE_INSERT_BOTH_SOURCES],
      [karaokeCanceledInput(), ENQUEUE_INSERT_RESERVATION_ONLY],
    ] as const) {
      const tx = recorder([{ rows: [[notificationBusinessCauseKey(input)]] }]);
      await enqueue(tx.client, input);
      expect(tx.calls[0]?.normalized, input.notificationType).toBe(statement);
      expect(tx.calls[0]?.rowMode).toBe("array");
      expect(tx.calls[0]?.values).not.toContain(null);
    }
  });

  it("TC-DB-XFN-001-005 the reselect compares the columns with bound values only, the context as jsonb, by the Business Cause key", async () => {
    const { enqueue } = await load();
    const input = entryInput();
    const key = notificationBusinessCauseKey(input);
    const tx = recorder([{ rows: [] }, { rows: [[true]] }]);
    await enqueue(tx.client, input);
    expect(tx.calls[1]?.normalized).toMatch(ENQUEUE_RESELECT);
    expect(tx.calls[1]?.rowMode).toBe("array");
    expect(sent(tx.calls[1])).toEqual([
      "ENTRY_PURCHASE_CONFIRMED",
      "11",
      "12",
      null,
      expect.any(String),
      key,
    ]);
  });
});

describe("TC-DB-XFN-002-004 openConsistencyReviewCase builds the INSERT of the three granted columns and the reselect from the Drizzle table declaration (DEV-DB-004, DB-XFN-002)", () => {
  it("TC-DB-XFN-002-004 the INSERT names and binds only the dedupe key, the reason and the Auth Subject, and is sent in array row mode", async () => {
    const { open } = await load();
    const tx = recorder([{ rows: [[CASE_REF]] }]);
    await open(tx.client, authInput());
    expect(tx.calls[0]?.normalized).toBe(OPEN_INSERT);
    expect(tx.calls[0]?.rowMode).toBe("array");
  });

  it("TC-DB-XFN-002-004 the reselect projects the Public Reference and resolved_at IS NOT NULL by the dedupe key", async () => {
    const { open } = await load();
    const tx = recorder([{ rows: [] }, { rows: [[CASE_REF, true]] }]);
    await open(tx.client, authInput());
    expect(tx.calls[1]?.normalized).toMatch(OPEN_RESELECT);
    expect(tx.calls[1]?.rowMode).toBe("array");
  });
});
