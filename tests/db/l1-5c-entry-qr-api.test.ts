// PR-L1-5c C1 (TC-TQR-TOK-011-001, TC-TQR-TOK-013-002, TC-TQR-TOK-014-001, TC-TQR-DSP-001-001, TC-TQR-DSP-005-001,
// TC-TQR-REC-005-001, TC-DB-TQR-002-002, TC-REL-DB-008-002, TC-REL-DB-009-011, G3/G4 on a real PostgreSQL 17):
// API-TKT-003 (GET /api/v1/self/entry-tickets/{ticket_ref}/qr), SPEC-110 §33 (UCR-110-035), from an HTTP request to the
// database: createApp with createOwnerTicketQrRepository on the app_api_runtime role (verified TLS, only the column
// grants of the migrations), a synthetic keyring and the in-memory rate limit; the Principal source is a stub that names
// a real Business Profile row. TQR-TOK-010 / 011 / 013 / 014, TQR-DSP-001 / 005, TQR-REC-005, DB-TQR-002,
// REL-DB-006..009. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic
// data only; no payload is written in source or shown by an assertion (TST-TQR-001). Written before the implementation,
// so the cases fail until PR-L1-5c C2 to C4.
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOwnerTicketQrRepository } from "../../packages/db/src/index.ts";
import {
  type QrSecureRandom,
  qrLookupDigestsForRead,
  systemQrSecureRandom,
} from "../../packages/security/src/index.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { runtimePool, seedEvent } from "../harness/db/order-release-fixtures.ts";
import { sqlstateError } from "../harness/db/owner-order-faults.ts";
import { pastInstant, rewriteFingerprint } from "../harness/db/owner-order-fixtures.ts";
import { seedEntryCheckin } from "../harness/db/owner-ticket-fixtures.ts";
import {
  casesOf,
  type QrTicket,
  type QrTicketState,
  seedEntryToken,
  seedQrTicket,
  storedKeyVersionOf,
  type TokenDamage,
  tablesHoldingPayload,
  tokenCounts,
  tokenFingerprint,
} from "../harness/db/owner-ticket-qr-fixtures.ts";
import { eventsOf, qrApp } from "../harness/db/owner-ticket-qr-rig.ts";
import { failingPoolStatement } from "../harness/db/statement-faults.ts";
import { syntheticQrKeyring } from "../harness/qr.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 90000 });

const CACHE = "no-store, private, max-age=0";
const MISSING = "00000000-0000-4000-8000-0000000007ff";
const keyring = syntheticQrKeyring({ current: 1 });

let admin: Client;
let ca: string;
let pool: Pool;
let eventId: string;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 5);
  eventId = await seedEvent(admin);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const appFor = (
  ticket: QrTicket,
  options: {
    pool?: Pool;
    keyring?: typeof keyring;
    random?: QrSecureRandom;
    lines?: string[];
  } = {},
) =>
  qrApp(ticket.owner, {
    store: createOwnerTicketQrRepository(options.pool ?? pool),
    keyring: options.keyring ?? keyring,
    ...(options.random ? { random: options.random } : {}),
    ...(options.lines ? { lines: options.lines } : {}),
  });

const forbiddenRandom: QrSecureRandom = () => {
  throw new Error("the random source must not be read");
};

describe("TC-TQR-TOK-014-001 the first display issues one Token and every later display, from any session, returns the same QR (TQR-TOK-010, TQR-TOK-014, API-TKT-003, DB-TQR-002)", () => {
  it("TC-TQR-TOK-014-001 the first answer is {ticket_ref, qr_payload, state VALID}, protected; one ACTIVE row holds the digest of that payload and an envelope under the current key version", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const app = appFor(ticket);
    const answer = await app.get(ticket.ref);
    expect([answer.status, answer.code]).toEqual([200, undefined]);
    expect(answer.dataKeys).toEqual(["qr_payload", "state", "ticket_ref"]);
    expect([answer.state, answer.ticketRef]).toEqual(["VALID", ticket.ref]);
    expect(/^r39x1\.ent\.[A-Za-z0-9_-]{43}$/.test(answer.payload as string)).toBe(true);
    expect([answer.cacheControl, answer.pragma]).toEqual([CACHE, "no-cache"]);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
    const row = (
      await admin.query(
        `SELECT format_version, purpose, protection_key_version AS version, revoked_at, karaoke_ticket_id,
                octet_length(protected_token_material) AS bytes, lookup_digest
           FROM app.qr_tokens WHERE entry_ticket_id = $1::bigint`,
        [ticket.id.toString()],
      )
    ).rows[0] as Record<string, unknown>;
    expect([row.format_version, row.purpose, row.version, row.bytes]).toEqual([
      "r39x1",
      "ENTRY",
      1,
      61,
    ]);
    expect([row.revoked_at, row.karaoke_ticket_id]).toEqual([null, null]);
    const [digest] = qrLookupDigestsForRead(keyring, answer.payload);
    expect(Buffer.from(digest?.digest as Uint8Array).equals(row.lookup_digest as Buffer)).toBe(
      true,
    );
    expect(await casesOf(admin, ticket)).toEqual([]);
  });

  it("TC-TQR-TOK-014-001 a reload, another session, an upper-case reference and unknown query parameters give the same QR without drawing randomness, adding or rewriting a row; the issue is logged once", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const lines: string[] = [];
    const first = await appFor(ticket, { lines }).get(ticket.ref);
    expect(first.status).toBe(200);
    const token = await tokenFingerprint(admin, ticket);
    const before = await rewriteFingerprint(admin);
    for (const [ref, query] of [
      [ticket.ref, ""],
      [ticket.ref.toUpperCase(), ""],
      [ticket.ref, "?refresh=1&state=USED&owner_profile_ref=x"],
    ] as const) {
      const again = await appFor(ticket, { lines, random: forbiddenRandom }).get(ref, query);
      expect([again.status, again.hash, again.ticketRef]).toEqual([200, first.hash, ticket.ref]);
    }
    expect(await tokenFingerprint(admin, ticket)).toBe(token);
    expect(await rewriteFingerprint(admin)).toEqual(before);
    expect(eventsOf(lines, "qr.provisioning.completed")).toEqual([
      expect.objectContaining({
        level: "INFO",
        result: "SUCCESS",
        target_type: "ENTRY_TICKET",
        target_ref: ticket.ref,
        actor_ref: ticket.owner.ref,
        is_retry: false,
      }),
    ]);
    expect(lines.join("\n").includes(first.payload as string)).toBe(false);
  });
});

describe("TC-TQR-DSP-001-001 only the owner of a confirmed Ticket gets the QR, and a refused lookup issues nothing (TQR-DSP-001, TQR-TKT-002, BR-TKT-007, API-TKT-003)", () => {
  it("TC-TQR-DSP-001-001 a missing Ticket, another Profile's Ticket and a Ticket of an unconfirmed Order are the same 404 with no row written", async () => {
    const mine = await seedQrTicket(admin, eventId);
    const other = await seedQrTicket(admin, eventId);
    const unconfirmed = await seedQrTicket(admin, eventId, {
      owner: mine.owner,
      orderState: "AWAITING_PAYMENT",
    });
    const before = await rewriteFingerprint(admin);
    for (const ref of [MISSING, other.ref, unconfirmed.ref]) {
      const answer = await appFor(mine).get(ref);
      expect([answer.status, answer.code, answer.details], ref).toEqual([
        404,
        "RESOURCE_NOT_FOUND",
        null,
      ]);
      expect(answer.holdsPayload).toBe(false);
      expect(answer.cacheControl).toBe(CACHE);
    }
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

describe("TC-TQR-TOK-011-001 a failed random source issues nothing and changes nothing (TQR-TOK-011, API-TKT-003)", () => {
  for (const failingCall of [1, 2])
    it(`TC-TQR-TOK-011-001 a failure at draw ${failingCall} is 503 TEMPORARY_UNAVAILABLE with no row written and no Case; the next request issues one Token`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const before = await rewriteFingerprint(admin);
      let calls = 0;
      let fired = 0;
      const random: QrSecureRandom = (length) => {
        calls += 1;
        if (calls === failingCall) {
          fired += 1;
          throw new Error("synthetic random failure");
        }
        return systemQrSecureRandom(length);
      };
      const lines: string[] = [];
      const answer = await appFor(ticket, { random, lines }).get(ticket.ref);
      expect([answer.status, answer.code]).toEqual([503, "TEMPORARY_UNAVAILABLE"]);
      expect(answer.holdsPayload).toBe(false);
      expect(fired).toBe(1);
      expect(await rewriteFingerprint(admin)).toEqual(before);
      expect(eventsOf(lines, "security.fail_closed.triggered")).toEqual([]);
      expect(eventsOf(lines, "qr.provisioning.completed")).toEqual([]);
      expect((await appFor(ticket).get(ticket.ref)).status).toBe(200);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
    });
});

describe("TC-TQR-TOK-013-002 a Token of an older allowed key version keeps showing the same QR and is not rewritten (TQR-TOK-013, TQR-TOK-014, REL-TQR-002, REL-TQR-005, REL-TQR-006)", () => {
  it("TC-TQR-TOK-013-002 after the current version moves to 2, the version-1 row gives its QR and stays version 1; a new Ticket is issued under version 2", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const stored = await seedEntryToken(admin, ticket, keyring);
    const rotated = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const token = await tokenFingerprint(admin, ticket);
    for (let i = 0; i < 2; i++) {
      const answer = await appFor(ticket, { keyring: rotated }).get(ticket.ref);
      expect([answer.status, answer.hash]).toEqual([200, stored.hash]);
    }
    expect(await tokenFingerprint(admin, ticket)).toBe(token);
    expect(await storedKeyVersionOf(admin, ticket)).toBe(1);
    const fresh = await seedQrTicket(admin, eventId);
    expect((await appFor(fresh, { keyring: rotated }).get(fresh.ref)).status).toBe(200);
    expect(await storedKeyVersionOf(admin, fresh)).toBe(2);
  });
});

describe("TC-TQR-DSP-005-001 a terminal Ticket gets no QR even when an ACTIVE Token remains (TQR-DSP-005, API-TKT-003)", () => {
  const TERMINAL: QrTicketState[] = ["USED", "CANCELED", "EXPIRED"];
  for (const state of TERMINAL)
    it(`TC-TQR-DSP-005-001 ${state}, with or without an ACTIVE Token (even an unreadable one), is 409 STATE_CONFLICT with null details, no payload, no row written and no Case`, async () => {
      const bare = await seedQrTicket(admin, eventId, { state });
      const active = await seedQrTicket(admin, eventId, { state });
      await seedEntryToken(admin, active, keyring);
      const damaged = await seedQrTicket(admin, eventId, { state });
      await seedEntryToken(admin, damaged, keyring, { damage: "AEAD_AUTHENTICATION_FAILED" });
      const before = await rewriteFingerprint(admin);
      for (const ticket of [bare, active, damaged]) {
        const lines: string[] = [];
        const answer = await appFor(ticket, { lines, random: forbiddenRandom }).get(ticket.ref);
        expect([answer.status, answer.code, answer.details]).toEqual([409, "STATE_CONFLICT", null]);
        expect(answer.holdsPayload).toBe(false);
        expect(answer.cacheControl).toBe(CACHE);
        expect(eventsOf(lines, "ticket.consistency_check.completed")).toEqual([]);
      }
      expect(await rewriteFingerprint(admin)).toEqual(before);
    });

  it("TC-TQR-DSP-005-001 a USED Ticket with its Check-in is STATE_CONFLICT too (the terminal State is judged before the Check-in)", async () => {
    const ticket = await seedQrTicket(admin, eventId, { state: "USED" });
    await seedEntryCheckin(admin, ticket.ref, { checkedInAt: await pastInstant(admin, 1) });
    const answer = await appFor(ticket).get(ticket.ref);
    expect([answer.status, answer.code]).toEqual([409, "STATE_CONFLICT"]);
  });
});

describe("TC-TQR-REC-005-001 a VALID Ticket that has a Check-in gets no QR, no new Token and no Case (TQR-REC-005, TQR-REC-006, SPEC-080 §43, API-TKT-003)", () => {
  const variants: [string, TokenDamage | "none" | "good"][] = [
    ["no Token", "none"],
    ["an ACTIVE Token", "good"],
    ["an unreadable ACTIVE Token", "MALFORMED_ENVELOPE"],
  ];
  for (const [label, token] of variants)
    it(`TC-TQR-REC-005-001 with ${label}: 409 CONSISTENCY_REVIEW_REQUIRED with null details, nothing changes, one ticket.consistency_check.completed`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      if (token !== "none")
        await seedEntryToken(admin, ticket, keyring, token === "good" ? {} : { damage: token });
      await seedEntryCheckin(admin, ticket.ref, { checkedInAt: await pastInstant(admin, 1) });
      const before = await rewriteFingerprint(admin);
      const lines: string[] = [];
      const answer = await appFor(ticket, { lines, random: forbiddenRandom }).get(ticket.ref);
      expect([answer.status, answer.code, answer.details]).toEqual([
        409,
        "CONSISTENCY_REVIEW_REQUIRED",
        null,
      ]);
      expect(answer.holdsPayload).toBe(false);
      expect(await rewriteFingerprint(admin)).toEqual(before);
      expect(await casesOf(admin, ticket)).toEqual([]);
      expect(eventsOf(lines, "ticket.consistency_check.completed")).toEqual([
        expect.objectContaining({
          level: "ERROR",
          result: "FAILED",
          failure_class: "CONSISTENCY_FAILURE",
          error_code: "CONSISTENCY_REVIEW_REQUIRED",
          target_type: "ENTRY_TICKET",
          target_ref: ticket.ref,
        }),
      ]);
      expect(eventsOf(lines, "consistency_review.lifecycle.changed")).toEqual([]);
    });
});

// ---- failures and lost acknowledgements -------------------------------------------------------------------------------

const FIND = /entry_tickets/i;
const INSERT_TOKEN = /insert\s+into\s+"?app"?\."?qr_tokens/i;
const READ_TOKEN = /^(?![\s\S]*insert\s+into)[\s\S]*"?app"?\."?qr_tokens/i;

describe("TC-REL-DB-009-011 a temporary database failure at any step is 503 with no QR, and an automatically retried one still ends with one Token (REL-DB-001, REL-DB-009, API-TKT-003, SPEC-110 §50 / §51)", () => {
  const steps: [string, RegExp][] = [
    ["the owner-safe lookup", FIND],
    ["the read or the re-read of the Token", READ_TOKEN],
    ["the INSERT", INSERT_TOKEN],
  ];
  for (const [step, match] of steps)
    for (const code of ["57014", "08006"])
      it(`TC-REL-DB-009-011 ${step} failing with ${code} is 503 DATABASE_TEMPORARY_FAILURE (retryable), with no data and no row`, async () => {
        const ticket = await seedQrTicket(admin, eventId);
        const fault = failingPoolStatement(pool, match, sqlstateError(code));
        const answer = await appFor(ticket, { pool: fault.pool }).get(ticket.ref);
        expect([answer.status, answer.code, answer.retryable]).toEqual([
          503,
          "DATABASE_TEMPORARY_FAILURE",
          true,
        ]);
        expect(answer.dataKeys).toBeUndefined();
        expect(answer.holdsPayload).toBe(false);
        expect(fault.fired()).toBeGreaterThanOrEqual(1);
        expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
      });

  for (const code of ["40001", "40P01", "55P03"])
    it(`TC-REL-DB-009-011 the INSERT failing once with ${code} is retried: 200 and exactly one Token`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const fault = failingPoolStatement(pool, INSERT_TOKEN, sqlstateError(code), {
        times: "first",
      });
      const answer = await appFor(ticket, { pool: fault.pool }).get(ticket.ref);
      expect(answer.status).toBe(200);
      expect(fault.fired()).toBe(1);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
    });
});

async function lossyPool(mode: "drop_ack" | "drop_request") {
  const target = new URL(url as string);
  target.username = "app_api_runtime";
  target.password = "";
  const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
  const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
  lossy.on("error", () => undefined);
  return {
    pool: lossy,
    fired: () => proxy.fired(),
    close: async () => {
      await lossy.end();
      await proxy.close();
    },
  };
}

describe("TC-REL-DB-008-002 an unknown COMMIT result is read back, never replayed blindly, and reports no success or lifecycle it cannot see (REL-DB-006..008, OBS-REC-007, API-TKT-003)", () => {
  it("TC-REL-DB-008-002 the acknowledgement of the issue is lost after the COMMIT: the Token is read back and answered 200, one row, no provisioned event", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const lossy = await lossyPool("drop_ack");
    const lines: string[] = [];
    try {
      const answer = await appFor(ticket, { pool: lossy.pool, lines }).get(ticket.ref);
      expect(answer.status).toBe(200);
      expect(lossy.fired()).toBe(1);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
      expect(eventsOf(lines, "qr.provisioning.completed")).toEqual([]);
      expect((await appFor(ticket).get(ticket.ref)).hash).toBe(answer.hash);
    } finally {
      await lossy.close();
    }
  });

  it("TC-REL-DB-008-002 the COMMIT never arrives: 503 with no QR and no second attempt in the same request; the next request issues one Token", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const lossy = await lossyPool("drop_request");
    try {
      const answer = await appFor(ticket, { pool: lossy.pool }).get(ticket.ref);
      expect([answer.status, answer.code]).toEqual([503, "DATABASE_TEMPORARY_FAILURE"]);
      expect(answer.holdsPayload).toBe(false);
      expect(lossy.fired()).toBe(1);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
    } finally {
      await lossy.close();
    }
    expect((await appFor(ticket).get(ticket.ref)).status).toBe(200);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
  });

  for (const mode of ["drop_ack", "drop_request"] as const)
    it(`TC-REL-DB-008-002 the Case transaction's COMMIT is unknown (${mode}): 503, no lifecycle event; the next request converges on one Case`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      await seedEntryToken(admin, ticket, keyring, { damage: "AEAD_AUTHENTICATION_FAILED" });
      const lossy = await lossyPool(mode);
      const lines: string[] = [];
      try {
        const answer = await appFor(ticket, { pool: lossy.pool, lines }).get(ticket.ref);
        expect([answer.status, answer.code]).toEqual([503, "DATABASE_TEMPORARY_FAILURE"]);
        expect(lossy.fired()).toBe(1);
        expect(eventsOf(lines, "consistency_review.lifecycle.changed")).toEqual([]);
        expect(eventsOf(lines, "security.fail_closed.triggered")).toEqual([
          expect.objectContaining({
            control_category: "qr_key",
            failure_class: "CONSISTENCY_FAILURE",
            error_code: "DATABASE_TEMPORARY_FAILURE",
          }),
        ]);
      } finally {
        await lossy.close();
      }
      expect(await casesOf(admin, ticket)).toHaveLength(mode === "drop_ack" ? 1 : 0);
      const next: string[] = [];
      const answer = await appFor(ticket, { lines: next }).get(ticket.ref);
      expect([answer.status, answer.code]).toEqual([409, "CONSISTENCY_REVIEW_REQUIRED"]);
      expect(await casesOf(admin, ticket)).toHaveLength(1);
      expect(eventsOf(next, "consistency_review.lifecycle.changed")).toEqual([
        expect.objectContaining({
          review_lifecycle_action: mode === "drop_ack" ? "DEDUPE" : "OPEN",
        }),
      ]);
    });
});

describe("TC-DB-TQR-002-002 no column of the database holds the payload or the token after issue, reuse and failures (DB-TQR-002, SEC-QR-012, REL-TQR-011)", () => {
  it("TC-DB-TQR-002-002 after an issue, a reload, a failed issue, a lost acknowledgement and a Case, no app table holds them and no log record does", async () => {
    const lines: string[] = [];
    const ticket = await seedQrTicket(admin, eventId);
    const issued = await appFor(ticket, { lines }).get(ticket.ref);
    await appFor(ticket, { lines }).get(ticket.ref);
    const unlucky = await seedQrTicket(admin, eventId);
    await appFor(unlucky, { lines, random: forbiddenRandom }).get(unlucky.ref);
    const lostTicket = await seedQrTicket(admin, eventId);
    const lossy = await lossyPool("drop_ack");
    let lost: Awaited<ReturnType<ReturnType<typeof appFor>["get"]>>;
    try {
      lost = await appFor(lostTicket, { pool: lossy.pool, lines }).get(lostTicket.ref);
    } finally {
      await lossy.close();
    }
    const fault = failingPoolStatement(pool, INSERT_TOKEN, sqlstateError("XX000"));
    await appFor(unlucky, { pool: fault.pool, lines }).get(unlucky.ref);
    expect(fault.fired()).toBe(1);
    // A Case on a Token whose digest no longer matches: the restored payload exists only in memory.
    await admin.query(
      "UPDATE app.qr_tokens SET lookup_digest = sha256(lookup_digest) WHERE entry_ticket_id = $1::bigint",
      [ticket.id.toString()],
    );
    expect((await appFor(ticket, { lines }).get(ticket.ref)).status).toBe(409);
    expect([issued.status, lost.status]).toEqual([200, 200]);
    const payloads = [issued.payload as string, lost.payload as string];
    expect(await tablesHoldingPayload(admin, payloads)).toEqual([]);
    const text = lines.join("\n");
    expect(payloads.some((payload) => text.includes(payload.slice(-43)))).toBe(false);
  });
});
