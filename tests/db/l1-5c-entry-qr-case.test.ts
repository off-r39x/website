// PR-L1-5c C1 (TC-REL-TQR-007-001, TC-REL-TQR-007-002, TC-REL-REC-023-001..004, G3/G4/G10, real PostgreSQL 17): an
// ACTIVE Token that cannot be restored (SPEC-150 REL-TQR-007, REL-REC-023, UCR-110-035; SPEC-110 §33 API-TKT-003 4;
// SPEC-160 OBS-REC-004..008, OBS-SEC-010). From an HTTP request to the database: createApp with
// createOwnerTicketQrRepository on the app_api_runtime role. Races are barriers PostgreSQL itself reports, never sleeps.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only; no
// payload, digest or material is shown by an assertion (TST-TQR-001). Written before the implementation, so the cases
// fail until PR-L1-5c C2 to C4.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOwnerTicketQrRepository } from "../../packages/db/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  runtimePool,
  seedEvent,
  untilBlockedAny,
  warmPool,
} from "../harness/db/order-release-fixtures.ts";
import { pastInstant, rewriteFingerprint } from "../harness/db/owner-order-fixtures.ts";
import { seedEntryCheckin } from "../harness/db/owner-ticket-fixtures.ts";
import { installInsertBarrier } from "../harness/db/owner-ticket-qr-faults.ts";
import {
  casesOf,
  type QrTicket,
  resolveCases,
  revokeActiveToken,
  seedEntryToken,
  seedQrTicket,
  setTicketState,
  type TokenDamage,
  TQR_REASON,
  tokenCounts,
  tokenFingerprint,
  tqrDedupeKey,
} from "../harness/db/owner-ticket-qr-fixtures.ts";
import { eventsOf, type QrAnswer, qrApp } from "../harness/db/owner-ticket-qr-rig.ts";
import { changingPoolStatement } from "../harness/db/statement-faults.ts";
import { syntheticQrKeyring } from "../harness/qr.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 90000 });

const keyring = syntheticQrKeyring({ current: 1 });
const PARALLEL = 20;
const LIFECYCLE = "consistency_review.lifecycle.changed";
const FAIL_CLOSED = "security.fail_closed.triggered";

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
  pool = runtimePool(url as string, ca, PARALLEL + 2);
  await warmPool(pool, PARALLEL + 2);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

type Repository = ReturnType<typeof createOwnerTicketQrRepository>;

const appFor = (ticket: QrTicket, lines: string[] = [], store?: Repository) =>
  qrApp(ticket.owner, {
    store: store ?? createOwnerTicketQrRepository(pool),
    keyring,
    lines,
  });

const damagedTicket = async (damage: TokenDamage = "AEAD_AUTHENTICATION_FAILED") => {
  const ticket = await seedQrTicket(admin, eventId);
  await seedEntryToken(admin, ticket, keyring, { damage });
  return ticket;
};

const inputOf = (ticket: QrTicket) => ({ profileRef: ticket.owner.ref, ticketRef: ticket.ref });

const expectReview = (answer: QrAnswer) => {
  expect([answer.status, answer.code, answer.details]).toEqual([
    409,
    "CONSISTENCY_REVIEW_REQUIRED",
    null,
  ]);
  expect(answer.holdsPayload).toBe(false);
};

const actionsOf = (lines: readonly string[]) =>
  eventsOf(lines, LIFECYCLE).map((event) => event.review_lifecycle_action);

describe("TC-REL-TQR-007-001 an ACTIVE Token of an allowed key version that cannot be restored opens one Case and issues no new Token (REL-TQR-007, REL-REC-023, API-TKT-003)", () => {
  const conditions: [string, TokenDamage, boolean][] = [
    ["an altered authentication tag", "AEAD_AUTHENTICATION_FAILED", false],
    ["another Ticket's material", "AEAD_AUTHENTICATION_FAILED", true],
    ["a truncated envelope", "MALFORMED_ENVELOPE", false],
    ["a lookup digest of something else", "LOOKUP_DIGEST_MISMATCH", false],
  ];
  for (const [label, condition, foreign] of conditions)
    it(`TC-REL-TQR-007-001 ${label}: 409, one Case (${condition}) naming only the Ticket, the row unchanged, one lifecycle OPEN and one fail-closed event`, async () => {
      const ticket = await seedQrTicket(admin, eventId);
      const other = await seedQrTicket(admin, eventId);
      await seedEntryToken(
        admin,
        ticket,
        keyring,
        foreign ? { boundTo: other.id } : { damage: condition },
      );
      const token = await tokenFingerprint(admin, ticket);
      const lines: string[] = [];
      expectReview(await appFor(ticket, lines).get(ticket.ref));
      expect(await tokenFingerprint(admin, ticket)).toBe(token);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 0 });
      const cases = await casesOf(admin, ticket);
      expect(cases).toEqual([
        {
          dedupe_key: tqrDedupeKey(ticket.ref, 1),
          reason_code: TQR_REASON,
          details: { condition },
          resolved: false,
          case_ref: cases[0]?.case_ref,
          other_targets: 0,
        },
      ]);
      expect(eventsOf(lines, LIFECYCLE)).toEqual([
        expect.objectContaining({
          review_lifecycle_action: "OPEN",
          consistency_review_ref: cases[0]?.case_ref,
          error_code: TQR_REASON,
          actor_ref: ticket.owner.ref,
        }),
      ]);
      expect(eventsOf(lines, FAIL_CLOSED)).toEqual([
        expect.objectContaining({
          control_category: "qr_key",
          level: "ERROR",
          result: "FAILED",
          failure_class: "CONSISTENCY_FAILURE",
          error_code: "CONSISTENCY_REVIEW_REQUIRED",
        }),
      ]);
      const stored = (
        await admin.query(
          "SELECT lookup_digest, protected_token_material FROM app.qr_tokens WHERE entry_ticket_id = $1::bigint",
          [ticket.id.toString()],
        )
      ).rows[0] as { lookup_digest: Buffer; protected_token_material: Buffer };
      const text = lines.join("\n");
      for (const bytes of [stored.lookup_digest, stored.protected_token_material])
        for (const encoding of ["hex", "base64", "base64url"] as const)
          expect(text.includes(bytes.toString(encoding))).toBe(false);
      expect(text.includes("r150:")).toBe(false);
    });

  it("TC-REL-TQR-007-001 the repository opens nothing when its check passes, when the Ticket is terminal or checked in, when there is no ACTIVE Token or when the Ticket is not the owner's", async () => {
    const repository = createOwnerTicketQrRepository(pool);
    const good = await seedQrTicket(admin, eventId);
    await seedEntryToken(admin, good, keyring);
    let inspected = 0;
    const passing = await repository.openQrTokenCorrelationCase({
      ...inputOf(good),
      inspect: () => {
        inspected += 1;
        return undefined;
      },
    });
    expect([passing.kind, inspected]).toEqual(["recovered", 1]);

    const used = await seedQrTicket(admin, eventId, { state: "USED" });
    await seedEntryToken(admin, used, keyring);
    const checkedIn = await damagedTicket();
    await seedEntryCheckin(admin, checkedIn.ref, { checkedInAt: await pastInstant(admin, 1) });
    const bare = await seedQrTicket(admin, eventId);
    const foreign = await damagedTicket();
    const before = await rewriteFingerprint(admin);
    const failing = () => "MALFORMED_ENVELOPE" as const;
    const open = (input: ReturnType<typeof inputOf>) =>
      repository.openQrTokenCorrelationCase({ ...input, inspect: failing });
    expect(await open(inputOf(used))).toEqual({
      kind: "ticket_state",
      state: "USED",
      checkedIn: false,
    });
    expect(await open(inputOf(checkedIn))).toEqual({
      kind: "ticket_state",
      state: "VALID",
      checkedIn: true,
    });
    expect(await open(inputOf(bare))).toEqual({ kind: "no_active_token" });
    expect(await open({ profileRef: bare.owner.ref, ticketRef: foreign.ref })).toEqual({
      kind: "not_found",
    });
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

describe("TC-REL-TQR-007-002 a Token of a key version that is not allowed for reads fails closed with no Case (REL-TQR-005, REL-TQR-007, SEC-QR-009, API-TKT-003)", () => {
  it("TC-REL-TQR-007-002 503 TEMPORARY_UNAVAILABLE, no Case, the row unchanged, one fail-closed event of SECURITY_FAILURE per request", async () => {
    const ticket = await seedQrTicket(admin, eventId);
    await seedEntryToken(admin, ticket, keyring, { storedKeyVersion: 9 });
    const before = await rewriteFingerprint(admin);
    for (let i = 0; i < 2; i++) {
      const lines: string[] = [];
      const answer = await appFor(ticket, lines).get(ticket.ref);
      expect([answer.status, answer.code]).toEqual([503, "TEMPORARY_UNAVAILABLE"]);
      expect(answer.holdsPayload).toBe(false);
      expect(eventsOf(lines, LIFECYCLE)).toEqual([]);
      expect(eventsOf(lines, FAIL_CLOSED)).toEqual([
        expect.objectContaining({
          control_category: "qr_key",
          level: "ERROR",
          result: "FAILED",
          failure_class: "SECURITY_FAILURE",
          error_code: "TEMPORARY_UNAVAILABLE",
        }),
      ]);
    }
    expect(await casesOf(admin, ticket)).toEqual([]);
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

describe("TC-REL-REC-023-001 the Case key is per Ticket and epoch, and retries and parallel requests converge on one Case (REL-REC-007, REL-REC-023, DB-XFN-002, OBS-REC-005)", () => {
  it("TC-REL-REC-023-001 a retry finds the same Case even when the condition has changed: details stay, one row, DEDUPE; a resolved Case of another Ticket or reason does not move the epoch", async () => {
    const neighbour = await damagedTicket();
    expectReview(await appFor(neighbour).get(neighbour.ref));
    await resolveCases(admin, neighbour);
    const ticket = await damagedTicket("MALFORMED_ENVELOPE");
    await admin.query(
      `INSERT INTO app.consistency_review_cases(dedupe_key, reason_code, entry_ticket_id, resolved_at)
       VALUES ($1, 'TQR_CHECKIN_STATE_INCONSISTENT', $2::bigint, now())`,
      [`synthetic-other-reason-${ticket.ref}`, ticket.id.toString()],
    );
    const lines: string[] = [];
    expectReview(await appFor(ticket, lines).get(ticket.ref));
    await admin.query(
      "UPDATE app.qr_tokens SET protected_token_material = $2 WHERE entry_ticket_id = $1::bigint",
      [ticket.id.toString(), Buffer.alloc(61, 1)],
    );
    for (let i = 0; i < 2; i++) expectReview(await appFor(ticket, lines).get(ticket.ref));
    const own = (await casesOf(admin, ticket)).filter((row) => row.reason_code === TQR_REASON);
    expect(own.map((row) => [row.dedupe_key, row.details])).toEqual([
      [tqrDedupeKey(ticket.ref, 1), { condition: "MALFORMED_ENVELOPE" }],
    ]);
    expect(actionsOf(lines)).toEqual(["OPEN", "DEDUPE", "DEDUPE"]);
  });

  it("TC-REL-REC-023-001 twenty requests standing at their INSERT at once: all 409, one Case, one OPEN and nineteen DEDUPE, no new Token", async () => {
    const ticket = await damagedTicket();
    const token = await tokenFingerprint(admin, ticket);
    const lines: string[] = [];
    const barrier = await installInsertBarrier(admin, "app.consistency_review_cases");
    try {
      await barrier.hold();
      const pending = Array.from({ length: PARALLEL }, () => appFor(ticket, lines).get(ticket.ref));
      await barrier.waiting(PARALLEL);
      expect(await casesOf(admin, ticket)).toEqual([]);
      await barrier.release();
      for (const answer of await Promise.all(pending)) expectReview(answer);
    } finally {
      await barrier.remove();
    }
    expect(await casesOf(admin, ticket)).toHaveLength(1);
    expect(actionsOf(lines).filter((action) => action === "OPEN")).toHaveLength(1);
    expect(actionsOf(lines).filter((action) => action === "DEDUPE")).toHaveLength(PARALLEL - 1);
    expect(await tokenFingerprint(admin, ticket)).toBe(token);
  });
});

describe("TC-REL-REC-023-002 a recurrence after resolution is a new Case; a resolution after the observation is the same one (REL-REC-013, REL-REC-023, OBS-REC-005)", () => {
  it("TC-REL-REC-023-002 after resolve the next request opens epoch-2 as RECURRENCE and the one after converges on it", async () => {
    const ticket = await damagedTicket();
    expectReview(await appFor(ticket).get(ticket.ref));
    await resolveCases(admin, ticket);
    const lines: string[] = [];
    expectReview(await appFor(ticket, lines).get(ticket.ref));
    expectReview(await appFor(ticket, lines).get(ticket.ref));
    expect((await casesOf(admin, ticket)).map((row) => [row.dedupe_key, row.resolved])).toEqual([
      [tqrDedupeKey(ticket.ref, 1), true],
      [tqrDedupeKey(ticket.ref, 2), false],
    ]);
    expect(actionsOf(lines)).toEqual(["RECURRENCE", "DEDUPE"]);
  });

  it("TC-REL-REC-023-002 a resolve committed between the count and the INSERT: the request converges on the resolved Case (DEDUPE), and only a later one recurs", async () => {
    const ticket = await damagedTicket();
    expectReview(await appFor(ticket).get(ticket.ref));
    const lines: string[] = [];
    const barrier = await installInsertBarrier(admin, "app.consistency_review_cases");
    try {
      await barrier.hold();
      const pending = appFor(ticket, lines).get(ticket.ref);
      await barrier.waiting(1);
      await resolveCases(admin, ticket);
      await barrier.release();
      expectReview(await pending);
    } finally {
      await barrier.remove();
    }
    expect((await casesOf(admin, ticket)).map((row) => row.dedupe_key)).toEqual([
      tqrDedupeKey(ticket.ref, 1),
    ]);
    expect(actionsOf(lines)).toEqual(["DEDUPE"]);
    const later: string[] = [];
    expectReview(await appFor(ticket, later).get(ticket.ref));
    expect(actionsOf(later)).toEqual(["RECURRENCE"]);
    expect(await casesOf(admin, ticket)).toHaveLength(2);
  });
});

describe("TC-REL-REC-023-003 the Case transaction reads again: what changed since the first read decides the answer and no Case is opened (REL-REC-023, API-TKT-003 4)", () => {
  /** A repository whose Case transaction starts only after `change` has committed. */
  const changedBeforeCase = (change: () => Promise<unknown>) => {
    const repository = createOwnerTicketQrRepository(pool);
    let fired = 0;
    const store: Repository = {
      ...repository,
      openQrTokenCorrelationCase: async (input) => {
        fired += 1;
        await change();
        return repository.openQrTokenCorrelationCase(input);
      },
    };
    return { store, fired: () => fired };
  };

  it("TC-REL-REC-023-003 a rotation to a readable Token: 200 with the new QR, no Case, no lifecycle and no fail-closed event", async () => {
    const ticket = await damagedTicket();
    let fresh = "";
    const hook = changedBeforeCase(async () => {
      await revokeActiveToken(admin, ticket);
      fresh = (await seedEntryToken(admin, ticket, keyring)).hash;
    });
    const lines: string[] = [];
    const answer = await appFor(ticket, lines, hook.store).get(ticket.ref);
    expect([answer.status, answer.hash]).toEqual([200, fresh]);
    expect(hook.fired()).toBe(1);
    expect(await casesOf(admin, ticket)).toEqual([]);
    expect(eventsOf(lines, LIFECYCLE)).toEqual([]);
    expect(eventsOf(lines, FAIL_CLOSED)).toEqual([]);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 1 });
  });

  const outcomes: [string, (ticket: QrTicket) => Promise<unknown>, number, string][] = [
    [
      "a rotation to a key version that is not allowed",
      async (ticket) => {
        await revokeActiveToken(admin, ticket);
        await seedEntryToken(admin, ticket, keyring, { storedKeyVersion: 9 });
      },
      503,
      "TEMPORARY_UNAVAILABLE",
    ],
    [
      "the Ticket becoming USED",
      (ticket) => setTicketState(admin, ticket, "USED"),
      409,
      "STATE_CONFLICT",
    ],
    [
      "a Check-in on the VALID Ticket",
      async (ticket) =>
        seedEntryCheckin(admin, ticket.ref, { checkedInAt: await pastInstant(admin, 1) }),
      409,
      "CONSISTENCY_REVIEW_REQUIRED",
    ],
    [
      "the Order no longer being CONFIRMED",
      (ticket) =>
        admin.query(
          `UPDATE app.orders SET state = 'REVIEW_REQUIRED', confirmed_at = NULL
            WHERE id = (SELECT order_id FROM app.entry_tickets WHERE id = $1::bigint)`,
          [ticket.id.toString()],
        ),
      404,
      "RESOURCE_NOT_FOUND",
    ],
    [
      "the ACTIVE Token being revoked",
      (ticket) => revokeActiveToken(admin, ticket),
      503,
      "DATABASE_TEMPORARY_FAILURE",
    ],
  ];
  for (const [label, change, status, code] of outcomes)
    it(`TC-REL-REC-023-003 ${label}: ${status} ${code}, no Case and no lifecycle event`, async () => {
      const ticket = await damagedTicket();
      const hook = changedBeforeCase(() => change(ticket));
      const lines: string[] = [];
      const answer = await appFor(ticket, lines, hook.store).get(ticket.ref);
      expect([answer.status, answer.code]).toEqual([status, code]);
      expect(answer.holdsPayload).toBe(false);
      expect(hook.fired()).toBe(1);
      expect(await casesOf(admin, ticket)).toEqual([]);
      expect(eventsOf(lines, LIFECYCLE)).toEqual([]);
    });
});

describe("TC-REL-REC-023-004 a rotation that races the recording of the Case: the Token is read once more after the INSERT, and the foreign key check serializes the two (REL-REC-023, REL-TQR-007, SPEC-100 §48)", () => {
  /** What a rotation writes (REL-TQR-003): the old Token revoked and a readable one issued. Returns the new hash. */
  const rotate = async (client: Client, ticket: QrTicket) => {
    await revokeActiveToken(client, ticket);
    return (await seedEntryToken(client, ticket, keyring)).hash;
  };
  const lockTicket = (client: Client, ticket: QrTicket) =>
    client.query("SELECT id FROM app.entry_tickets WHERE id = $1::bigint FOR UPDATE", [
      ticket.id.toString(),
    ]);
  const withHolder = async (work: (holder: Client) => Promise<void>) => {
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await work(holder);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  };
  const expectNewQr = (answer: QrAnswer, hash: string, lines: readonly string[]) => {
    expect([answer.status, answer.hash]).toEqual([200, hash]);
    expect(eventsOf(lines, LIFECYCLE)).toEqual([]);
    expect(eventsOf(lines, FAIL_CLOSED)).toEqual([]);
  };

  it("TC-REL-REC-023-004 a rotation committed after the Case transaction read the Token and before its INSERT: 200 with the new QR, no Case and no event", async () => {
    const ticket = await damagedTicket();
    const lines: string[] = [];
    const barrier = await installInsertBarrier(admin, "app.consistency_review_cases");
    try {
      await barrier.hold();
      const pending = appFor(ticket, lines).get(ticket.ref);
      await barrier.waiting(1);
      const fresh = await rotate(admin, ticket);
      await barrier.release();
      expectNewQr(await pending, fresh, lines);
      expect(await barrier.reached()).toBe(1);
    } finally {
      await barrier.remove();
    }
    expect(await casesOf(admin, ticket)).toEqual([]);
    expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 1 });
  });

  it("TC-REL-REC-023-004 the same rotation when an unresolved Case exists: 200 with the new QR, and the Case is unchanged with no DEDUPE", async () => {
    const ticket = await damagedTicket();
    expectReview(await appFor(ticket).get(ticket.ref));
    const cases = await casesOf(admin, ticket);
    expect(cases).toHaveLength(1);
    const lines: string[] = [];
    const barrier = await installInsertBarrier(admin, "app.consistency_review_cases");
    try {
      await barrier.hold();
      const pending = appFor(ticket, lines).get(ticket.ref);
      await barrier.waiting(1);
      const fresh = await rotate(admin, ticket);
      await barrier.release();
      expectNewQr(await pending, fresh, lines);
    } finally {
      await barrier.remove();
    }
    expect(await casesOf(admin, ticket)).toEqual(cases);
  });

  it("TC-REL-REC-023-004 a rotation that holds the Ticket row when the INSERT arrives: the INSERT waits for its COMMIT, then 200 with the new QR and no Case", async () => {
    const ticket = await damagedTicket();
    const lines: string[] = [];
    await withHolder(async (holder) => {
      await holder.query("BEGIN");
      await lockTicket(holder, ticket);
      const fresh = await rotate(holder, ticket);
      const pending = appFor(ticket, lines).get(ticket.ref);
      await untilBlockedAny(admin, 1);
      await holder.query("COMMIT");
      expectNewQr(await pending, fresh, lines);
    });
    expect(await casesOf(admin, ticket)).toEqual([]);
  });

  it("TC-REL-REC-023-004 a rotation that starts after the INSERT waits for the COMMIT of the Case: 409 with one Case, and the next display shows the new QR", async () => {
    const ticket = await damagedTicket();
    const lines: string[] = [];
    const barrier = await installInsertBarrier(admin, "app.consistency_review_cases", "AFTER");
    try {
      await withHolder(async (holder) => {
        await barrier.hold();
        const pending = appFor(ticket, lines).get(ticket.ref);
        await barrier.waiting(1);
        await holder.query("BEGIN");
        const locked = lockTicket(holder, ticket);
        // The request waits at the barrier and the rotation on the request's FOR KEY SHARE.
        await untilBlockedAny(admin, 2);
        await barrier.release();
        expectReview(await pending);
        await locked;
        expect(await casesOf(admin, ticket)).toHaveLength(1);
        const fresh = await rotate(holder, ticket);
        await holder.query("COMMIT");
        expect(actionsOf(lines)).toEqual(["OPEN"]);
        const later: string[] = [];
        expectNewQr(await appFor(ticket, later).get(ticket.ref), fresh, later);
      });
    } finally {
      await barrier.remove();
    }
    expect(await casesOf(admin, ticket)).toHaveLength(1);
  });

  // Between the first read of the Case transaction and its INSERT, in each pass: nothing holds the Ticket row there.
  const BEFORE_CASE_INSERT = /^SAVEPOINT entry_qr_case$/;
  const replace = async (client: Client, ticket: QrTicket, damage: TokenDamage) => {
    await revokeActiveToken(client, ticket);
    await seedEntryToken(client, ticket, keyring, { damage });
  };
  const conditionsOf = async (ticket: QrTicket) =>
    (await casesOf(admin, ticket)).map((found) => found.details);

  for (const damage of [
    "LOOKUP_DIGEST_MISMATCH",
    "MALFORMED_ENVELOPE",
    "AEAD_AUTHENTICATION_FAILED",
  ] as const)
    it(`TC-REL-REC-023-004 a rotation to another Token that cannot be restored (${damage}): recorded from the start, one Case with the condition of the new Token and one OPEN`, async () => {
      const ticket = await damagedTicket("AEAD_AUTHENTICATION_FAILED");
      const race = changingPoolStatement(pool, BEFORE_CASE_INSERT, async (call) => {
        if (call === 1) await replace(admin, ticket, damage);
      });
      const lines: string[] = [];
      const store = createOwnerTicketQrRepository(race.pool);
      expectReview(await appFor(ticket, lines, store).get(ticket.ref));
      expect(race.calls()).toBe(2);
      expect(await conditionsOf(ticket)).toEqual([{ condition: damage }]);
      expect(actionsOf(lines)).toEqual(["OPEN"]);
      expect(await tokenCounts(admin, ticket)).toEqual({ active: 1, revoked: 1 });
    });

  it("TC-REL-REC-023-004 the same rotation while it holds the Ticket row: the INSERT waits for its COMMIT, then one Case with the condition of the new Token", async () => {
    const ticket = await damagedTicket("AEAD_AUTHENTICATION_FAILED");
    const lines: string[] = [];
    await withHolder(async (holder) => {
      await holder.query("BEGIN");
      await lockTicket(holder, ticket);
      await replace(holder, ticket, "MALFORMED_ENVELOPE");
      const pending = appFor(ticket, lines).get(ticket.ref);
      await untilBlockedAny(admin, 1);
      await holder.query("COMMIT");
      expectReview(await pending);
    });
    expect(await conditionsOf(ticket)).toEqual([{ condition: "MALFORMED_ENVELOPE" }]);
    expect(actionsOf(lines)).toEqual(["OPEN"]);
  });

  it("TC-REL-REC-023-004 the same rotation when an unresolved Case exists: the Case is unchanged and observed once (DEDUPE)", async () => {
    const ticket = await damagedTicket("AEAD_AUTHENTICATION_FAILED");
    expectReview(await appFor(ticket).get(ticket.ref));
    const cases = await casesOf(admin, ticket);
    const race = changingPoolStatement(pool, BEFORE_CASE_INSERT, async (call) => {
      if (call === 1) await replace(admin, ticket, "MALFORMED_ENVELOPE");
    });
    const lines: string[] = [];
    expectReview(
      await appFor(ticket, lines, createOwnerTicketQrRepository(race.pool)).get(ticket.ref),
    );
    expect(race.calls()).toBe(2);
    expect(await casesOf(admin, ticket)).toEqual(cases);
    expect(actionsOf(lines)).toEqual(["DEDUPE"]);
  });

  it("TC-REL-REC-023-004 a second rotation, to a readable Token, while the new Token is being recorded: 200 with that QR, no Case and no event", async () => {
    const ticket = await damagedTicket();
    let fresh = "";
    const race = changingPoolStatement(pool, BEFORE_CASE_INSERT, async (call) => {
      if (call === 1) await replace(admin, ticket, "MALFORMED_ENVELOPE");
      else fresh = await rotate(admin, ticket);
    });
    const lines: string[] = [];
    const store = createOwnerTicketQrRepository(race.pool);
    expectNewQr(await appFor(ticket, lines, store).get(ticket.ref), fresh, lines);
    expect(race.calls()).toBe(2);
    expect(await casesOf(admin, ticket)).toEqual([]);
  });

  it("TC-REL-REC-023-004 a second rotation to a Token that cannot be restored either: 503 DATABASE_TEMPORARY_FAILURE, no Case and no lifecycle event; the next request records the current Token", async () => {
    const ticket = await damagedTicket("AEAD_AUTHENTICATION_FAILED");
    const race = changingPoolStatement(pool, BEFORE_CASE_INSERT, (call) =>
      replace(admin, ticket, call === 1 ? "MALFORMED_ENVELOPE" : "LOOKUP_DIGEST_MISMATCH"),
    );
    const lines: string[] = [];
    const store = createOwnerTicketQrRepository(race.pool);
    const answer = await appFor(ticket, lines, store).get(ticket.ref);
    expect([answer.status, answer.code]).toEqual([503, "DATABASE_TEMPORARY_FAILURE"]);
    expect(answer.holdsPayload).toBe(false);
    expect(race.calls()).toBe(2);
    expect(await casesOf(admin, ticket)).toEqual([]);
    expect(eventsOf(lines, LIFECYCLE)).toEqual([]);
    expect(eventsOf(lines, FAIL_CLOSED)).toHaveLength(1);
    expectReview(await appFor(ticket).get(ticket.ref));
    expect(await conditionsOf(ticket)).toEqual([{ condition: "LOOKUP_DIGEST_MISMATCH" }]);
  });

  it("TC-REL-REC-023-004 a check-in that holds the Ticket row and makes it USED: the INSERT waits, then 409 STATE_CONFLICT and no Case", async () => {
    const ticket = await damagedTicket();
    const lines: string[] = [];
    await withHolder(async (holder) => {
      await holder.query("BEGIN");
      await lockTicket(holder, ticket);
      await seedEntryCheckin(holder, ticket.ref, { checkedInAt: await pastInstant(admin, 1) });
      await setTicketState(holder, ticket, "USED");
      const pending = appFor(ticket, lines).get(ticket.ref);
      await untilBlockedAny(admin, 1);
      await holder.query("COMMIT");
      const answer = await pending;
      expect([answer.status, answer.code]).toEqual([409, "STATE_CONFLICT"]);
      expect(answer.holdsPayload).toBe(false);
    });
    expect(await casesOf(admin, ticket)).toEqual([]);
    expect(eventsOf(lines, LIFECYCLE)).toEqual([]);
  });
});
