// PR-L1-5c C1 (TC-TQR-DSP-001-001, TC-TQR-DSP-005-001, TC-TQR-TOK-014-001, TC-REL-DB-008-002, TC-REL-DB-009-011, G3/G4
// on a real PostgreSQL 17): createOwnerTicketQrRepository on the app_api_runtime role (only the column grants of the
// migrations). Contract: ref/planning/20261231-l1-5c-interface.md (SPEC-110 §33 API-TKT-003, SPEC-150 REL-DB-001..010,
// SPEC-160 query names). Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Synthetic data only; no material is printed by an assertion. Written before the repository exists, so the cases fail
// until PR-L1-5c C2 and C3.
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOwnerTicketQrRepository } from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { issueQrTokenMaterial, recoverQrPayload } from "../../packages/security/src/index.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { runtimePool, seedEvent } from "../harness/db/order-release-fixtures.ts";
import { sqlstateError } from "../harness/db/owner-order-faults.ts";
import { pastInstant, rewriteFingerprint } from "../harness/db/owner-order-fixtures.ts";
import { seedEntryCheckin } from "../harness/db/owner-ticket-fixtures.ts";
import {
  casesOf,
  payloadHash,
  type QrTicket,
  seedEntryToken,
  seedQrTicket,
  tokenCounts,
  tokenFingerprint,
} from "../harness/db/owner-ticket-qr-fixtures.ts";
import { failingPoolStatement } from "../harness/db/statement-faults.ts";
import { syntheticQrKeyring } from "../harness/qr.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 90000 });

const keyring = syntheticQrKeyring({ current: 1 });
const MISSING = "00000000-0000-4000-8000-0000000007ff";
const FIND_QUERY = "owner_ticket_qr.find_ticket";
const READ_QUERY = "owner_ticket_qr.read_qr";
const PROVISION_QUERY = "owner_ticket_qr.provision_token";
const CASE_QUERY = "owner_ticket_qr.open_case";
const FIND = /entry_tickets/i;
const INSERT_TOKEN = /insert\s+into\s+"?app"?\."?qr_tokens/i;
const READ_TOKEN = /^(?![\s\S]*insert\s+into)[\s\S]*"?app"?\."?qr_tokens/i;
const INSERT_CASE = /insert\s+into\s+"?app"?\."?consistency_review_cases/i;

let admin: Client;
let ca: string;
let eventId: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  eventId = await seedEvent(admin);
  pool = runtimePool(url as string, ca, 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const inputOf = (ticket: QrTicket) => ({ profileRef: ticket.owner.ref, ticketRef: ticket.ref });

function issuer(ticket: QrTicket) {
  const hashes: string[] = [];
  return {
    hashes,
    issue: () => {
      const made = issueQrTokenMaterial(keyring, {
        purpose: "ENTRY",
        ticketInternalId: ticket.id,
      });
      hashes.push(payloadHash(made.payload));
      return {
        lookupDigest: made.lookupDigest,
        protectedTokenMaterial: made.protectedTokenMaterial,
        protectionKeyVersion: made.protectionKeyVersion,
      };
    },
  };
}

const hashOfToken = (
  ticket: QrTicket,
  token: { protectedTokenMaterial: Uint8Array; protectionKeyVersion: number },
) =>
  payloadHash(
    recoverQrPayload(keyring, {
      purpose: "ENTRY",
      ticketInternalId: ticket.id,
      protectionKeyVersion: token.protectionKeyVersion,
      protectedTokenMaterial: token.protectedTokenMaterial,
    }),
  );

const provision = (ticket: QrTicket, target: Pool = pool) => {
  const own = issuer(ticket);
  return {
    own,
    run: () =>
      createOwnerTicketQrRepository(target).provisionEntryQrToken({
        ...inputOf(ticket),
        issue: own.issue,
      }),
  };
};

describe("TC-TQR-DSP-001-001 the repository reads only the owner's Tickets of a CONFIRMED Order (TQR-DSP-001, TQR-TKT-002, DB-SEC-001)", () => {
  it("TC-TQR-DSP-001-001 found for the owner; not_found for a missing Ticket, another Profile's and an unconfirmed Order's, on every method, and nothing is issued", async () => {
    const mine = await seedQrTicket(admin, eventId);
    const other = await seedQrTicket(admin, eventId);
    const unconfirmed = await seedQrTicket(admin, eventId, {
      owner: mine.owner,
      orderState: "PREPARED",
    });
    const repository = createOwnerTicketQrRepository(pool);
    expect(await repository.findOwnerTicket(inputOf(mine))).toEqual({ kind: "found" });
    const before = await rewriteFingerprint(admin);
    for (const ticketRef of [MISSING, other.ref, unconfirmed.ref]) {
      const input = { profileRef: mine.owner.ref, ticketRef };
      expect(await repository.findOwnerTicket(input)).toEqual({ kind: "not_found" });
      expect(await repository.readOwnerTicketQr(input)).toEqual({ kind: "not_found" });
      const own = issuer(mine);
      expect(await repository.provisionEntryQrToken({ ...input, issue: own.issue })).toEqual({
        kind: "not_found",
      });
    }
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

describe("TC-TQR-TOK-014-001 the repository reads the ACTIVE Token and returns it instead of writing a second one (TQR-TOK-010, TQR-TOK-014)", () => {
  it("TC-TQR-TOK-014-001 readOwnerTicketQr reports id, State, Check-in and the ACTIVE Token (not a revoked one); provisioning over it returns it with created false", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const repository = createOwnerTicketQrRepository(pool);
    expect(await repository.readOwnerTicketQr(inputOf(ticket))).toEqual({
      kind: "found",
      ticketInternalId: ticket.id,
      state: "VALID",
      checkedIn: false,
      activeToken: null,
    });
    await seedEntryToken(admin, ticket, keyring);
    await admin.query(
      "UPDATE app.qr_tokens SET lifecycle_state = 'REVOKED', revoked_at = now() WHERE entry_ticket_id = $1::bigint",
      [ticket.id.toString()],
    );
    const current = await seedEntryToken(admin, ticket, keyring);
    const read = await repository.readOwnerTicketQr(inputOf(ticket));
    if (read.kind !== "found" || !read.activeToken) throw new Error("no ACTIVE Token read");
    expect(hashOfToken(ticket, read.activeToken)).toBe(current.hash);
    expect(read.activeToken.protectionKeyVersion).toBe(1);
    const token = await tokenFingerprint(admin, ticket);
    const second = provision(ticket);
    const result = await second.run();
    if (result.kind !== "active") throw new Error(`unexpected ${result.kind}`);
    expect(result.created).toBe(false);
    expect(hashOfToken(ticket, result.token)).toBe(current.hash);
    expect(await tokenFingerprint(admin, ticket)).toBe(token);
  });

  it("TC-TQR-TOK-014-001 a first provisioning returns the committed row with created true", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const first = provision(ticket);
    const result = await first.run();
    if (result.kind !== "active") throw new Error(`unexpected ${result.kind}`);
    expect([result.created, first.own.hashes.length]).toEqual([true, 1]);
    expect(hashOfToken(ticket, result.token)).toBe(first.own.hashes[0]);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
  });
});

describe("TC-TQR-DSP-005-001 provisioning a Ticket that is terminal or checked in writes nothing and says why (TQR-DSP-005, TQR-REC-005)", () => {
  it("TC-TQR-DSP-005-001 USED, CANCELED, EXPIRED and VALID-with-Check-in answer ticket_state and leave no row", async () => {
    const tickets: [QrTicket, string, boolean][] = [];
    for (const state of ["USED", "CANCELED", "EXPIRED"] as const)
      tickets.push([await seedQrTicket(admin, eventId, { state }), state, false]);
    const checkedIn = await seedQrTicket(admin, eventId);
    await seedEntryCheckin(admin, checkedIn.ref, { checkedInAt: await pastInstant(admin, 1) });
    tickets.push([checkedIn, "VALID", true]);
    const before = await rewriteFingerprint(admin);
    for (const [ticket, state, isCheckedIn] of tickets)
      expect(await provision(ticket).run()).toEqual({
        kind: "ticket_state",
        state,
        checkedIn: isCheckedIn,
      });
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

const capture = (target: Pool) => {
  const events: LogEvent[] = [];
  observeDatabase(target, { log: (event) => events.push(event) });
  return events;
};

describe("TC-REL-DB-009-011 the repository turns a temporary failure into unavailable, retries only 40001 / 40P01 / 55P03, and throws the rest (REL-DB-001, REL-DB-002, REL-DB-009, SPEC-160 query names)", () => {
  const reads: [string, string, RegExp][] = [
    ["findOwnerTicket", FIND_QUERY, FIND],
    ["readOwnerTicketQr", READ_QUERY, READ_TOKEN],
  ];
  for (const [method, queryName, match] of reads)
    for (const [code, temporary] of [
      ["57014", true],
      ["08006", true],
      ["XX000", false],
      ["42501", false],
    ] as const)
      it(`TC-REL-DB-009-011 ${method} failing with ${code} is ${temporary ? "unavailable" : "thrown"}, logged under ${queryName}`, async () => {
        const ticket = await seedQrTicket(admin, eventId);
        const fault = failingPoolStatement(pool, match, sqlstateError(code));
        const events = capture(fault.pool);
        const repository = createOwnerTicketQrRepository(fault.pool);
        const call = () =>
          method === "findOwnerTicket"
            ? repository.findOwnerTicket(inputOf(ticket))
            : repository.readOwnerTicketQr(inputOf(ticket));
        if (temporary) expect(await call()).toEqual({ kind: "unavailable" });
        else await expect(call()).rejects.toMatchObject({ code });
        expect(fault.fired()).toBe(1);
        expect(events.filter((event) => event.query_name === queryName).length).toBeGreaterThan(0);
        expect(JSON.stringify(events).includes(ticket.ref)).toBe(false);
      });

  const steps: [string, RegExp][] = [
    ["the INSERT", INSERT_TOKEN],
    ["the re-read", READ_TOKEN],
  ];
  for (const [step, match] of steps) {
    for (const code of ["40001", "40P01", "55P03"])
      it(`TC-REL-DB-009-011 ${step} failing once with ${code} retries with new material and ends with one Token`, async () => {
        const ticket = await seedQrTicket(admin, eventId);
        const fault = failingPoolStatement(pool, match, sqlstateError(code), { times: "first" });
        const events = capture(fault.pool);
        const attempt = provision(ticket, fault.pool);
        const result = await attempt.run();
        if (result.kind !== "active") throw new Error(`unexpected ${result.kind}`);
        expect([result.created, fault.fired(), attempt.own.hashes.length]).toEqual([true, 1, 2]);
        expect(hashOfToken(ticket, result.token)).toBe(attempt.own.hashes[1]);
        expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
        expect(events).toContainEqual(
          expect.objectContaining({
            event_name: "db.transaction.retry_scheduled",
            query_name: PROVISION_QUERY,
          }),
        );
      });
    for (const [code, temporary] of [
      ["40001", true],
      ["57014", true],
      ["08006", true],
      ["XX000", false],
    ] as const)
      it(`TC-REL-DB-009-011 ${step} failing every time with ${code} is ${temporary ? "unavailable" : "thrown"} and leaves no row`, async () => {
        const ticket = await seedQrTicket(admin, eventId);
        const fault = failingPoolStatement(pool, match, sqlstateError(code));
        const attempt = provision(ticket, fault.pool);
        if (temporary) expect(await attempt.run()).toEqual({ kind: "unavailable" });
        else await expect(attempt.run()).rejects.toMatchObject({ code });
        // Only a serialization failure is retried; a statement timeout or a lost connection is not (REL-DB-010).
        if (code === "40001") expect(fault.fired()).toBeGreaterThan(1);
        else expect(fault.fired()).toBe(1);
        expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
      });
  }

  it("TC-REL-DB-009-011 an exception of issue() writes nothing, comes out as it is and is not recorded as a database failure", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const failure = new Error("synthetic issue failure");
    const observed = failingPoolStatement(pool, /a^/, () => failure).pool;
    const events = capture(observed);
    await expect(
      createOwnerTicketQrRepository(observed).provisionEntryQrToken({
        ...inputOf(ticket),
        issue: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
    expect(events.length).toBeGreaterThan(0);
    expect(events.filter((event) => event.level !== "INFO")).toEqual([]);
  });

  it("TC-REL-DB-009-011 an exception of issue() comes out even when the end of its empty transaction is unknown", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const failure = new Error("synthetic issue failure");
    const fault = failingPoolStatement(pool, /^COMMIT/, () =>
      Object.assign(new Error("synthetic"), { code: "57014" }),
    );
    await expect(
      createOwnerTicketQrRepository(fault.pool).provisionEntryQrToken({
        ...inputOf(ticket),
        issue: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(fault.fired()).toBe(1);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
  });

  for (const [code, expected] of [
    ["40001", "review"],
    ["57014", "unavailable"],
  ] as const)
    it(`TC-REL-DB-009-011 the Case INSERT failing ${expected === "review" ? "once" : "every time"} with ${code} ends as ${expected}`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      await seedEntryToken(admin, ticket, keyring);
      const fault = failingPoolStatement(pool, INSERT_CASE, sqlstateError(code), {
        times: expected === "review" ? "first" : "every",
      });
      const events = capture(fault.pool);
      const result = await createOwnerTicketQrRepository(fault.pool).openQrTokenCorrelationCase({
        ...inputOf(ticket),
        inspect: () => "MALFORMED_ENVELOPE",
      });
      expect(result.kind).toBe(expected);
      expect(fault.fired()).toBeGreaterThan(0);
      expect(await casesOf(admin, ticket)).toHaveLength(expected === "review" ? 1 : 0);
      expect(events.some((event) => event.query_name === CASE_QUERY)).toBe(true);
    });
});

describe("TC-REL-DB-008-002 the repository reports an unknown COMMIT as commit_unknown and does not run again (REL-DB-006..008)", () => {
  for (const mode of ["drop_ack", "drop_request"] as const)
    it(`TC-REL-DB-008-002 provisioning and Case opening with ${mode}: commit_unknown, one attempt each, committed only when the server got the COMMIT`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const broken = await seedQrTicket(admin, eventId);
      await seedEntryToken(admin, broken, keyring);
      const target = new URL(url as string);
      target.username = "app_api_runtime";
      target.password = "";
      const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
      const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
      lossy.on("error", () => undefined);
      try {
        const attempt = provision(ticket, lossy);
        expect(await attempt.run()).toEqual({ kind: "commit_unknown" });
        expect(attempt.own.hashes).toHaveLength(1);
        expect(proxy.fired()).toBe(1);
        expect(
          await createOwnerTicketQrRepository(lossy).openQrTokenCorrelationCase({
            ...inputOf(broken),
            inspect: () => "LOOKUP_DIGEST_MISMATCH",
          }),
        ).toEqual({ kind: "commit_unknown" });
        expect(proxy.fired()).toBe(2);
      } finally {
        await lossy.end();
        await proxy.close();
      }
      const committed = mode === "drop_ack" ? 1 : 0;
      expect(await tokenCounts(admin, ticket)).toEqual({ active: committed, revoked: 0 });
      expect(await casesOf(admin, broken)).toHaveLength(committed);
    });
});
