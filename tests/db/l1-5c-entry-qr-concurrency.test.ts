// PR-L1-5c C1 (TC-TQR-TOK-010-001, TC-TQR-TOK-010-002, TC-REL-TQR-001-001, G10 concurrency, real PostgreSQL 17):
// the first provisioning of the Entry QR under concurrency (SPEC-150 REL-TQR-001, TQR-TOK-010 / 011 / 013,
// ux_qr_tokens_entry_active, SPEC-170 §35, TST-CON-001..003). The race windows are made by barriers (test-database
// triggers, row locks held by the administrator), never by sleeps: PostgreSQL itself reports the waiting backends before
// the test lets them go. The verdict is counts, hashes and the final database state, never which request wins. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before
// the implementation, so the cases fail until PR-L1-5c C2 to C4.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOwnerTicketQrRepository } from "../../packages/db/src/index.ts";
import { issueQrTokenMaterial, recoverQrPayload } from "../../packages/security/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  runtimePool,
  seedEvent,
  untilBlockedAny,
  warmPool,
} from "../harness/db/order-release-fixtures.ts";
import { pastInstant, rewriteFingerprint } from "../harness/db/owner-order-fixtures.ts";
import { seedEntryCheckin } from "../harness/db/owner-ticket-fixtures.ts";
import {
  installInsertBarrier,
  installSkippedTokenInsert,
} from "../harness/db/owner-ticket-qr-faults.ts";
import {
  casesOf,
  payloadHash,
  type QrTicket,
  seedEntryToken,
  seedQrTicket,
  setTicketState,
  tokenCounts,
  tokenFingerprint,
} from "../harness/db/owner-ticket-qr-fixtures.ts";
import { eventsOf, qrApp } from "../harness/db/owner-ticket-qr-rig.ts";
import { syntheticQrKeyring } from "../harness/qr.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 90000 });

const keyring = syntheticQrKeyring({ current: 1 });
const PARALLEL = 20;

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
  // Room for every racing transaction at once and two autocommit reads beside them.
  pool = runtimePool(url as string, ca, PARALLEL + 2);
  await warmPool(pool, PARALLEL + 2);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const appFor = (ticket: QrTicket, lines: string[] = []) =>
  qrApp(ticket.owner, { store: createOwnerTicketQrRepository(pool), keyring, lines });

const inputOf = (ticket: QrTicket) => ({ profileRef: ticket.owner.ref, ticketRef: ticket.ref });

/** An `issue` that counts its calls and remembers the hashes of the payloads it built. */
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

async function holderClient(): Promise<Client> {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}

describe("TC-TQR-TOK-010-001 twenty first displays at the same time end with one ACTIVE Token and one QR (TQR-TOK-010, TQR-TOK-013, REL-TQR-001, ux_qr_tokens_entry_active)", () => {
  it("TC-TQR-TOK-010-001 all twenty stand at their INSERT before any commits; all are 200 with the same payload, one row, no revoke, each attempted once, one provisioned event", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const lines: string[] = [];
    const barrier = await installInsertBarrier(admin, "app.qr_tokens");
    try {
      await barrier.hold();
      const pending = Array.from({ length: PARALLEL }, () => appFor(ticket, lines).get(ticket.ref));
      await barrier.waiting(PARALLEL);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
      await barrier.release();
      const answers = await Promise.all(pending);
      expect(answers.map((answer) => answer.status)).toEqual(Array(PARALLEL).fill(200));
      expect(new Set(answers.map((answer) => answer.hash)).size).toBe(1);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
      // A loser that needed a second transaction (its re-read did not see the winner) would INSERT again.
      expect(await barrier.reached()).toBe(PARALLEL);
      expect(eventsOf(lines, "qr.provisioning.completed")).toHaveLength(1);
    } finally {
      await barrier.remove();
    }
  });
});

describe("TC-REL-TQR-001-001 a loser waits for the winner and then takes its Token, or issues its own when the winner rolls back (REL-TQR-001, TQR-TOK-010, ux_qr_tokens_entry_active)", () => {
  for (const outcome of ["COMMIT", "ROLLBACK"] as const)
    it(`TC-REL-TQR-001-001 the winner holds its uncommitted INSERT and then does ${outcome}: the request waits on the unique index`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const winner = await holderClient();
      try {
        await winner.query("BEGIN");
        const held = await seedEntryToken(winner, ticket, keyring);
        const own = issuer(ticket);
        let settled = false;
        const loser = createOwnerTicketQrRepository(pool)
          .provisionEntryQrToken({ ...inputOf(ticket), issue: own.issue })
          .finally(() => {
            settled = true;
          });
        await untilBlockedAny(admin, 1);
        expect(settled).toBe(false);
        await winner.query(outcome);
        const result = await loser;
        if (result.kind !== "active") throw new Error(`unexpected ${result.kind}`);
        expect(result.created).toBe(outcome === "ROLLBACK");
        expect(own.hashes).toHaveLength(1);
        expect(hashOfToken(ticket, result.token)).toBe(
          outcome === "COMMIT" ? held.hash : own.hashes[0],
        );
        expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
      } finally {
        await winner.query("ROLLBACK").catch(() => undefined);
        await winner.end();
      }
    });

  // The Token of the winner stays ACTIVE in every row (DB-TQR-004): having read one is not enough to answer it.
  const afterTheWinner: [
    string,
    (winner: Client, ticket: QrTicket) => Promise<unknown>,
    number,
    string,
  ][] = [
    [
      "a Check-in and USED",
      async (winner, ticket) => {
        await seedEntryToken(winner, ticket, keyring);
        await seedEntryCheckin(winner, ticket.ref, { checkedInAt: await pastInstant(admin, 1) });
        await setTicketState(winner, ticket, "USED");
      },
      409,
      "STATE_CONFLICT",
    ],
    [
      "a Check-in on the VALID Ticket",
      async (winner, ticket) => {
        await seedEntryToken(winner, ticket, keyring);
        await seedEntryCheckin(winner, ticket.ref, { checkedInAt: await pastInstant(admin, 1) });
      },
      409,
      "CONSISTENCY_REVIEW_REQUIRED",
    ],
    [
      "a Token of a key version that is not allowed",
      (winner, ticket) => seedEntryToken(winner, ticket, keyring, { storedKeyVersion: 9 }),
      503,
      "TEMPORARY_UNAVAILABLE",
    ],
  ];
  for (const [label, write, status, code] of afterTheWinner)
    it(`TC-REL-TQR-001-001 the winner's Token is committed with ${label}: the loser answers ${status} ${code} and no QR`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const winner = await holderClient();
      try {
        await winner.query("BEGIN");
        await write(winner, ticket);
        const pending = appFor(ticket).get(ticket.ref);
        await untilBlockedAny(admin, 1);
        await winner.query("COMMIT");
        const answer = await pending;
        expect([answer.status, answer.code]).toEqual([status, code]);
        expect(answer.holdsPayload).toBe(false);
        expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
        expect(await casesOf(admin, ticket)).toEqual([]);
      } finally {
        await winner.query("ROLLBACK").catch(() => undefined);
        await winner.end();
      }
    });

  it("TC-REL-TQR-001-001 two requests, the first held after its INSERT: the second waits and both answer the first one's QR", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const barrier = await installInsertBarrier(admin, "app.qr_tokens", "AFTER");
    try {
      await barrier.hold();
      const first = appFor(ticket).get(ticket.ref);
      await barrier.waiting(1);
      const second = appFor(ticket).get(ticket.ref);
      // The first waits at the barrier and the second on the first one's index entry.
      await untilBlockedAny(admin, 2);
      await barrier.release();
      const answers = await Promise.all([first, second]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect(answers[1]?.hash).toBe(answers[0]?.hash);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
    } finally {
      await barrier.remove();
    }
  });

  it("TC-REL-TQR-001-001 an INSERT that writes nothing while no ACTIVE Token can be read (a revoke in between) is tried in one new transaction, and only one", async () => {
    const once = await seedQrTicket(admin, eventId);
    let skip = await installSkippedTokenInsert(admin, 1);
    try {
      const own = issuer(once);
      const result = await createOwnerTicketQrRepository(pool).provisionEntryQrToken({
        ...inputOf(once),
        issue: own.issue,
      });
      if (result.kind !== "active") throw new Error(`unexpected ${result.kind}`);
      expect(result.created).toBe(true);
      expect(own.hashes).toHaveLength(2);
      expect(hashOfToken(once, result.token)).toBe(own.hashes[1]);
      expect(await skip.fired()).toBe(2);
      expect(await tokenCounts(admin, once)).toEqual({ active: 1, revoked: 0 });
    } finally {
      await skip.remove();
    }
    const never = await seedQrTicket(admin, eventId);
    skip = await installSkippedTokenInsert(admin, 100);
    try {
      const answer = await appFor(never).get(never.ref);
      expect([answer.status, answer.code]).toEqual([503, "DATABASE_TEMPORARY_FAILURE"]);
      expect(answer.holdsPayload).toBe(false);
      expect(await skip.fired()).toBe(2);
      expect(await tokenCounts(admin, never)).toEqual({ active: 0, revoked: 0 });
    } finally {
      await skip.remove();
    }
  });

  it("TC-REL-TQR-001-001 only the ACTIVE-per-Ticket conflict is absorbed: a lookup digest that collides with another Token's is an error, not a silent no-op", async () => {
    const other = await seedQrTicket(admin, eventId);
    await seedEntryToken(admin, other, keyring);
    const ticket = await seedQrTicket(admin, eventId);
    const taken = (
      await admin.query(
        "SELECT lookup_digest FROM app.qr_tokens WHERE entry_ticket_id = $1::bigint",
        [other.id.toString()],
      )
    ).rows[0].lookup_digest as Buffer;
    const own = issuer(ticket);
    const outcome = await createOwnerTicketQrRepository(pool)
      .provisionEntryQrToken({
        ...inputOf(ticket),
        issue: () => ({ ...own.issue(), lookupDigest: taken }),
      })
      .then(
        (result) => ({ kind: result.kind, code: undefined }),
        (error: { code?: string }) => ({ kind: "threw", code: error.code }),
      );
    expect(outcome).toEqual({ kind: "threw", code: "23505" });
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
  });
});

describe("TC-TQR-TOK-010-002 provisioning and a check-in of the same Ticket in both orders (TQR-TOK-010, TQR-REC-006, SPEC-100 §26, API-TKT-003)", () => {
  const checkIn = async (holder: Client, ticket: QrTicket, consume: boolean) => {
    await seedEntryCheckin(holder, ticket.ref, { checkedInAt: await pastInstant(admin, 1) });
    if (consume)
      await holder.query("UPDATE app.entry_tickets SET state = 'USED' WHERE id = $1::bigint", [
        ticket.id.toString(),
      ]);
  };
  const lockTicket = (holder: Client, ticket: QrTicket) =>
    holder.query("SELECT id FROM app.entry_tickets WHERE id = $1::bigint FOR UPDATE", [
      ticket.id.toString(),
    ]);

  for (const [label, consume, code] of [
    ["VALID -> USED with its Check-in", true, "STATE_CONFLICT"],
    ["a Check-in row on a Ticket still VALID", false, "CONSISTENCY_REVIEW_REQUIRED"],
  ] as const)
    it(`TC-TQR-TOK-010-002 the check-in first (${label}): the request's INSERT waits, then sees it and answers 409 ${code} with no Token left`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const holder = await holderClient();
      try {
        await holder.query("BEGIN");
        await lockTicket(holder, ticket);
        await checkIn(holder, ticket, consume);
        const pending = appFor(ticket).get(ticket.ref);
        await untilBlockedAny(admin, 1);
        await holder.query("COMMIT");
        const answer = await pending;
        expect([answer.status, answer.code]).toEqual([409, code]);
        expect(answer.holdsPayload).toBe(false);
        expect(await tokenCounts(admin, ticket)).toEqual({ active: 0, revoked: 0 });
        expect(await casesOf(admin, ticket)).toEqual([]);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
      }
    });

  it("TC-TQR-TOK-010-002 the provisioning first: the check-in's row lock waits for it, the QR is answered, and afterwards the USED Ticket shows none while its Token stays", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    const barrier = await installInsertBarrier(admin, "app.qr_tokens", "AFTER");
    const holder = await holderClient();
    try {
      await barrier.hold();
      const pending = appFor(ticket).get(ticket.ref);
      await barrier.waiting(1);
      await holder.query("BEGIN");
      const locked = lockTicket(holder, ticket);
      await untilBlockedAny(admin, 2);
      await barrier.release();
      const answer = await pending;
      expect(answer.status).toBe(200);
      await locked;
      await checkIn(holder, ticket, true);
      await holder.query("COMMIT");
      const token = await tokenFingerprint(admin, ticket);
      const before = await rewriteFingerprint(admin);
      const after = await appFor(ticket).get(ticket.ref);
      expect([after.status, after.code]).toEqual([409, "STATE_CONFLICT"]);
      expect(await tokenFingerprint(admin, ticket)).toBe(token);
      expect(await rewriteFingerprint(admin)).toEqual(before);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await barrier.remove();
    }
  });
});
