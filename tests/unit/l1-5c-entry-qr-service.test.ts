import { entryTicketQrResponseSchema } from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import { readOwnEntryQr } from "../../apps/api/src/api/services/index.ts";
import type { QrKeyring } from "../../packages/security/src/index.ts";
import {
  BROKEN_ROWS,
  CASE_REF,
  createRecordingQrStore,
  digestOf,
  expectAbsent,
  expectQrSuccess,
  fakeTicket,
  keyringV1,
  PROFILE_REF,
  payloadOf,
  REASON,
  type RecordingQrStore,
  redact,
  sealedToken,
  secretsOf,
  TERMINAL_STATES,
  TICKET_REF,
  type TicketStateLike,
  type TokenRowLike,
} from "../harness/api/owner-ticket-qr.ts";
import { expectSameQr, qrPayloadOf, sequenceRandom, syntheticQrKeyring } from "../harness/qr.ts";

// PR-L1-5c (TC-API-003-227, TC-API-003-228, G1 unit): the decision table of readOwnEntryQr (SPEC-110 §33 API-TKT-003
// steps 2-6, SPEC-150 REL-TQR-005, REL-TQR-007, REL-REC-023, REL-DB-006..008) over a recording store, and the strict
// response schema. The store's SQL, constraints and COMMIT are proven on a real PostgreSQL in tests/db. Written before
// the service exists. Synthetic data only; no failure message prints a payload (TST-DAT-010).

const INPUT = { profileRef: PROFILE_REF, ticketRef: TICKET_REF };
const read = (store: RecordingQrStore, keyring: QrKeyring = keyringV1()) =>
  readOwnEntryQr({ store, keyring }, INPUT);
const answerOf = async (store: RecordingQrStore, keyring?: QrKeyring) =>
  redact((await read(store, keyring)).answer) as unknown;

const DB_TEMP = { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
const STATE_CONFLICT = { kind: "rejected", code: "STATE_CONFLICT" };
const NOT_FOUND = { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
const CHECKIN = { kind: "checkin_inconsistent" };
const KEY_REFUSED = {
  kind: "temporary",
  code: "TEMPORARY_UNAVAILABLE",
  qrKeyRefusal: "SECURITY_FAILURE",
};
const review = (action: string) => ({
  kind: "review_required",
  review: { action, caseRef: CASE_REF, reasonCode: REASON },
});

const withToken = (row: TokenRowLike | null, overrides = {}) =>
  createRecordingQrStore([fakeTicket({ token: row, ...overrides })]);

describe("TC-API-003-227 the Ticket State and the Check-in are judged before the Token (SPEC-110 §33 steps 2-3, TQR-DSP-005)", () => {
  const { row } = sealedToken(keyringV1());

  it.each(TERMINAL_STATES)(
    "TC-API-003-227 a %s Ticket is STATE_CONFLICT with or without an Active Token and with or without a Check-in; nothing is issued",
    async (state) => {
      for (const token of [row, null])
        for (const checkedIn of [false, true]) {
          const store = withToken(token, { state, checkedIn });
          const result = await read(store);
          expect(redact(result.answer)).toEqual(STATE_CONFLICT);
          expect(result.provisioned).toBe(false);
          expect(store.sequence).toEqual(["read"]);
        }
    },
  );

  it("TC-API-003-227 a VALID Ticket with a Check-in is checkin_inconsistent: no payload, no issue, no Case", async () => {
    for (const token of [row, null]) {
      const store = withToken(token, { checkedIn: true });
      expect(await answerOf(store)).toEqual(CHECKIN);
      expect(store.sequence).toEqual(["read"]);
      expect(store.cases).toEqual([]);
    }
  });

  it("TC-API-003-227 a read that finds nothing is RESOURCE_NOT_FOUND and an unavailable one is DATABASE_TEMPORARY_FAILURE without a key refusal", async () => {
    for (const [result, expected] of [
      [{ kind: "not_found" }, NOT_FOUND],
      [{ kind: "unavailable" }, DB_TEMP],
    ] as const) {
      const store = withToken(row);
      store.queue("read", result);
      const answer = (await read(store)).answer;
      expect(redact(answer)).toEqual(expected);
      expect((answer as { qrKeyRefusal?: string }).qrKeyRefusal).toBeUndefined();
      expect(store.sequence).toEqual(["read"]);
    }
  });
});

describe("TC-API-003-227 an Active Token is restored and reused (TQR-TOK-010, TQR-TOK-013, REL-TQR-005)", () => {
  it("TC-API-003-227 the stored Token is answered with the same payload on every read and nothing is written", async () => {
    const { payload, row } = sealedToken(keyringV1());
    const store = withToken(row);
    for (let i = 0; i < 3; i++) {
      const result = await read(store);
      expectQrSuccess(result.answer, payload);
      expect(result.provisioned).toBe(false);
    }
    expect(store.sequence).toEqual(["read", "read", "read"]);
    expect(store.inputs[0]).toEqual(INPUT);
  });

  it("TC-API-003-227 a row of an older allowed version gives the same payload while the current version is newer, with no re-encryption", async () => {
    const old = sealedToken(syntheticQrKeyring({ current: 1, allowed: [1, 2] }));
    const store = withToken(old.row);
    const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    expectQrSuccess((await read(store, keyring)).answer, old.payload);
    expect(store.sequence).toEqual(["read"]);
    expect(store.ticket().token?.protectionKeyVersion).toBe(1);
  });
});

describe("TC-API-003-227 the first display issues one Token (TQR-TOK-002, TQR-TOK-008, SEC-QR-008)", () => {
  it("TC-API-003-227 no Token: the material of the current version is written (no payload, no raw token), then restored and answered", async () => {
    const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const store = createRecordingQrStore();
    const result = await read(store, keyring);
    expect(store.sequence).toEqual(["read", "provision"]);
    expect(store.issuedKeys).toEqual([
      ["lookupDigest", "protectedTokenMaterial", "protectionKeyVersion"],
    ]);
    const written = store.ticket().token as TokenRowLike;
    expect(written.protectionKeyVersion).toBe(2);
    const payload = payloadOf(keyring, written);
    expectQrSuccess(result.answer, payload);
    expect(result.provisioned).toBe(true);
    expect(Buffer.compare(written.lookupDigest, digestOf(keyring, 2, payload))).toBe(0);
    const raw = Buffer.from(payload.split(".")[2] ?? "", "base64url");
    for (const bytes of [written.lookupDigest, written.protectedTokenMaterial])
      expect(Buffer.from(bytes).includes(raw), "raw token in the row").toBe(false);
    expect(Buffer.compare(written.lookupDigest, raw) === 0, "digest is the raw token").toBe(false);
  });

  it("TC-API-003-227 the loser answers the winner's Token, not its own material, and is not provisioned", async () => {
    const winner = sealedToken(keyringV1());
    const store = createRecordingQrStore();
    store.before("provision", () => {
      store.ticket().token = winner.row;
    });
    const result = await read(store);
    expectQrSuccess(result.answer, winner.payload);
    expect(result.provisioned).toBe(false);
    expect(store.sequence).toEqual(["read", "provision"]);
  });

  it("TC-API-003-227 a retried transaction gets new material each attempt (SEC-QR-005) and the answer is the committed one", async () => {
    const keyring = keyringV1();
    const store = createRecordingQrStore();
    store.attempts = 2;
    const result = await read(store, keyring);
    const [first, second] = store.issued as [TokenRowLike, TokenRowLike];
    const payloads = [first, second].map((row) => payloadOf(keyring, row));
    expect(payloads[0] === payloads[1], "the same raw token twice").toBe(false);
    expect(
      Buffer.compare(
        first.protectedTokenMaterial.slice(1, 13),
        second.protectedTokenMaterial.slice(1, 13),
      ),
      "the same nonce twice",
    ).not.toBe(0);
    expectQrSuccess(result.answer, payloads[1] as string);
  });

  it.each([
    ["USED", false, STATE_CONFLICT],
    ["CANCELED", false, STATE_CONFLICT],
    ["EXPIRED", true, STATE_CONFLICT],
    ["VALID", true, CHECKIN],
  ] as const)(
    "TC-API-003-227 the Ticket turned %s (Check-in %s) inside the issue: that answer, nothing stored, no Case",
    async (state: TicketStateLike, checkedIn: boolean, expected) => {
      const store = createRecordingQrStore();
      store.before("provision", () => Object.assign(store.ticket(), { state, checkedIn }));
      const result = await read(store);
      expect(redact(result.answer)).toEqual(expected);
      expect(result.provisioned).toBe(false);
      expect(store.ticket().token).toBeNull();
      expect(store.sequence).toEqual(["read", "provision"]);
    },
  );

  it.each([
    ["not_found", NOT_FOUND],
    ["unavailable", DB_TEMP],
  ] as const)(
    "TC-API-003-227 an issue answered %s is not retried by the service",
    async (kind, expected) => {
      const store = createRecordingQrStore();
      store.queue("provision", { kind });
      const result = await read(store);
      expect(redact(result.answer)).toEqual(expected);
      expect((result.answer as { qrKeyRefusal?: string }).qrKeyRefusal).toBeUndefined();
      expect(store.sequence).toEqual(["read", "provision"]);
    },
  );

  it("TC-API-003-227 a failing random source is 503 TEMPORARY_UNAVAILABLE without a key refusal; nothing is stored and the next request issues (TQR-TOK-011)", async () => {
    for (const random of [
      () => {
        throw new Error("synthetic random failure");
      },
      () => new Uint8Array(1),
      // The token bytes are drawn, then the nonce fails.
      sequenceRandom([new Uint8Array(32)]),
    ]) {
      const store = createRecordingQrStore();
      const result = await readOwnEntryQr({ store, keyring: keyringV1(), random }, INPUT);
      expect(redact(result.answer)).toEqual({ kind: "temporary", code: "TEMPORARY_UNAVAILABLE" });
      expect((result.answer as { qrKeyRefusal?: string }).qrKeyRefusal).toBeUndefined();
      expect(result.provisioned).toBe(false);
      expect(store.ticket().token).toBeNull();
      expect(store.cases).toEqual([]);
      expect((await read(store)).provisioned).toBe(true);
    }
  });

  it("TC-API-003-227 the injected random port is the source of the token bytes and the nonce (TST-DAT-009)", async () => {
    const raw = new Uint8Array(32).fill(0x5a);
    const nonce = new Uint8Array(12).fill(0x3c);
    const random = sequenceRandom([raw, nonce]);
    const store = createRecordingQrStore();
    const result = await readOwnEntryQr({ store, keyring: keyringV1(), random }, INPUT);
    expectQrSuccess(result.answer, qrPayloadOf("ENTRY", raw));
    expect(random.calls).toEqual([32, 12]);
  });
});

describe("TC-API-003-227 an issue whose COMMIT result is unknown is read back once and never repeated (REL-DB-006..008)", () => {
  const unknown = (after?: (store: RecordingQrStore) => void) => {
    const store = createRecordingQrStore();
    store.queue("provision", { kind: "commit_unknown" });
    if (after) store.before("provision", () => after(store));
    return store;
  };

  it("TC-API-003-227 the Token is there: it is answered, and this request is not reported as the issuer", async () => {
    const committed = sealedToken(keyringV1());
    const store = unknown((s) => {
      s.ticket().token = committed.row;
    });
    const result = await read(store);
    expectQrSuccess(result.answer, committed.payload);
    expect(result.provisioned).toBe(false);
    expect(store.sequence).toEqual(["read", "provision", "read"]);
  });

  it("TC-API-003-227 no Token, or the read back is unavailable: DATABASE_TEMPORARY_FAILURE and no second issue", async () => {
    for (const unavailable of [false, true]) {
      const store = unknown((s) => {
        if (unavailable) s.queue("read", { kind: "unavailable" });
      });
      const result = await read(store);
      expect(redact(result.answer)).toEqual(DB_TEMP);
      expect(result.provisioned).toBe(false);
      expect(store.sequence).toEqual(["read", "provision", "read"]);
    }
  });

  it("TC-API-003-227 the read back finds a terminal State or a Check-in: that answer", async () => {
    for (const [change, expected] of [
      [{ state: "CANCELED" as const }, STATE_CONFLICT],
      [{ checkedIn: true }, CHECKIN],
    ] as const) {
      // The ACTIVE Token stays on a Ticket that became terminal (DB-TQR-004): it is not a reason to answer it.
      for (const token of [null, sealedToken(keyringV1()).row]) {
        const store = unknown((s) => Object.assign(s.ticket(), change, { token }));
        expect(redact((await read(store)).answer)).toEqual(expected);
        expect(store.sequence).toEqual(["read", "provision", "read"]);
      }
    }
  });

  it("TC-API-003-227 the read back no longer finds the owner's Ticket: RESOURCE_NOT_FOUND and no second issue", async () => {
    const store = unknown((s) => s.queue("read", { kind: "not_found" }));
    expect(redact((await read(store)).answer)).toEqual(NOT_FOUND);
    expect(store.sequence).toEqual(["read", "provision", "read"]);
  });

  it("TC-API-003-227 the Token read back, or the winner's, has a key version that is not allowed: TEMPORARY_UNAVAILABLE as a key refusal, no Case and no second issue", async () => {
    for (const commitUnknown of [true, false]) {
      const store = createRecordingQrStore();
      if (commitUnknown) store.queue("provision", { kind: "commit_unknown" });
      store.before("provision", () => {
        store.ticket().token = { ...sealedToken(keyringV1()).row, protectionKeyVersion: 9 };
      });
      const { answer, provisioned } = await read(store);
      expect(redact(answer)).toEqual(KEY_REFUSED);
      expect(provisioned).toBe(false);
      expect(store.cases).toEqual([]);
      expect(store.sequence.filter((name) => name === "provision")).toHaveLength(1);
    }
  });
});

describe("TC-API-003-227 a Token of an allowed version that cannot be restored opens a Case and is never replaced (REL-TQR-007, REL-REC-023)", () => {
  it.each(BROKEN_ROWS)(
    "TC-API-003-227 %s: condition %s, review_required, no issue and the row is unchanged",
    async (_label, condition, breakRow) => {
      const keyring = keyringV1();
      const row = breakRow(keyring, sealedToken(keyring).row);
      const store = withToken(row);
      const result = await read(store, keyring);
      expect(redact(result.answer)).toEqual(review("OPEN"));
      expect(result.provisioned).toBe(false);
      expect(store.inspections).toEqual([condition]);
      expect(store.sequence).toEqual(["read", "openCase"]);
      expect(store.ticket().token).toEqual(row);
    },
  );

  it("TC-API-003-227 the digest is compared with the row's own version: a digest under the other allowed version does not pass", async () => {
    const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const good = sealedToken(keyring);
    const store = withToken({ ...good.row, lookupDigest: digestOf(keyring, 1, good.payload) });
    expect(redact((await read(store, keyring)).answer)).toEqual(review("OPEN"));
    expect(store.inspections).toEqual(["LOOKUP_DIGEST_MISMATCH"]);
  });

  it("TC-API-003-227 an unrestorable winner or committed Token also goes to the Case and is never replaced", async () => {
    const [, , breakRow] = BROKEN_ROWS[0] as (typeof BROKEN_ROWS)[number];
    const bad = breakRow(keyringV1(), sealedToken(keyringV1()).row);
    for (const commitUnknown of [false, true]) {
      const store = createRecordingQrStore();
      if (commitUnknown) store.queue("provision", { kind: "commit_unknown" });
      store.before("provision", () => {
        store.ticket().token = bad;
      });
      expect(redact((await read(store)).answer)).toEqual(review("OPEN"));
      expect(store.ticket().token).toEqual(bad);
      expect(store.sequence.filter((name) => name === "provision")).toHaveLength(1);
    }
  });

  it.each(["OPEN", "RECURRENCE", "DEDUPE"])(
    "TC-API-003-227 the store's action %s is passed on with the Case reference and the reason",
    async (action) => {
      const keyring = keyringV1();
      const store = withToken({
        ...sealedToken(keyring).row,
        lookupDigest: new Uint8Array(32),
      });
      store.queue("openCase", { kind: "review", caseRef: CASE_REF, action });
      expect(redact((await read(store, keyring)).answer)).toEqual(review(action));
    },
  );
});

describe("TC-API-003-227 what the Case transaction finds when it opens no Case answers once (SPEC-110 §33 step 4)", () => {
  const broken = () => {
    const good = sealedToken(keyringV1());
    return withToken({ ...good.row, lookupDigest: new Uint8Array(32) });
  };

  it("TC-API-003-227 the Token was rotated between the two reads: inspect finds nothing and the new payload is answered", async () => {
    const store = broken();
    const rotated = sealedToken(keyringV1());
    store.before("openCase", () => {
      store.ticket().token = rotated.row;
    });
    const result = await read(store);
    expectQrSuccess(result.answer, rotated.payload);
    expect(result.provisioned).toBe(false);
    expect(store.inspections).toEqual([undefined]);
    expect(store.cases).toEqual([]);
    expect(store.sequence).toEqual(["read", "openCase"]);
  });

  it("TC-API-003-227 the re-read row has a version that is not allowed: inspect names no condition and the answer is 503 with a SECURITY_FAILURE refusal", async () => {
    const store = broken();
    store.before("openCase", () => {
      store.ticket().token = sealedToken(syntheticQrKeyring({ current: 2 })).row;
    });
    expect(await answerOf(store)).toEqual(KEY_REFUSED);
    expect(store.inspections).toEqual([undefined]);
    expect(store.cases).toEqual([]);
  });

  it.each([
    ["a terminal State", { kind: "ticket_state", state: "USED", checkedIn: true }, STATE_CONFLICT],
    ["a Check-in", { kind: "ticket_state", state: "VALID", checkedIn: true }, CHECKIN],
    ["a Ticket that is no longer the owner's", { kind: "not_found" }, NOT_FOUND],
  ])("TC-API-003-227 %s: that answer", async (_label, result, expected) => {
    const store = broken();
    store.queue("openCase", result);
    expect(await answerOf(store)).toEqual(expected);
    expect(store.sequence).toEqual(["read", "openCase"]);
  });

  it("TC-API-003-227 the Active Token is gone: DATABASE_TEMPORARY_FAILURE without a key refusal and without an issue in the same request", async () => {
    const store = broken();
    store.queue("openCase", { kind: "no_active_token" });
    const answer = (await read(store)).answer;
    expect(redact(answer)).toEqual(DB_TEMP);
    expect((answer as { qrKeyRefusal?: string }).qrKeyRefusal).toBeUndefined();
    expect(store.sequence).toEqual(["read", "openCase"]);
  });

  it.each(["unavailable", "commit_unknown"])(
    "TC-API-003-227 the Case is %s: DATABASE_TEMPORARY_FAILURE with a CONSISTENCY_FAILURE refusal and no review",
    async (kind) => {
      const store = broken();
      store.queue("openCase", { kind });
      expect(await answerOf(store)).toEqual({ ...DB_TEMP, qrKeyRefusal: "CONSISTENCY_FAILURE" });
      expect(store.sequence).toEqual(["read", "openCase"]);
    },
  );
});

describe("TC-API-003-227 a key version that is not allowed, and arguments the crypto refuses (REL-TQR-005, SEC-QR-009)", () => {
  it("TC-API-003-227 the row's version is not allowed: 503 with a SECURITY_FAILURE refusal, no Case, no new Token, row unchanged", async () => {
    const row = sealedToken(syntheticQrKeyring({ current: 2 })).row;
    // Even with a broken envelope, the version is judged first and no Case is opened.
    for (const token of [row, { ...row, protectedTokenMaterial: new Uint8Array(3) }]) {
      const store = withToken(token);
      const result = await read(store);
      expect(redact(result.answer)).toEqual(KEY_REFUSED);
      expect(result.provisioned).toBe(false);
      expect(store.sequence).toEqual(["read"]);
      expect(store.ticket().token).toEqual(token);
    }
  });

  it("TC-API-003-227 INVALID_ARGUMENT (an impossible version or Ticket id) is thrown, not turned into a Case or a 503", async () => {
    const good = sealedToken(keyringV1()).row;
    for (const [store, label] of [
      [withToken({ ...good, protectionKeyVersion: 0 }), "version 0"],
      [createRecordingQrStore([fakeTicket({ ticketInternalId: 0n })]), "Ticket id 0 at issue"],
    ] as const) {
      await expect(read(store), label).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(store.cases, label).toEqual([]);
      expect(store.sequence, label).not.toContain("openCase");
    }
  });

  it("TC-API-003-227 a thrown store error is not swallowed into a success or a Case", async () => {
    for (const method of ["read", "provision"] as const) {
      const store = createRecordingQrStore();
      const error = new Error("synthetic store failure");
      store.throws(method, error);
      await expect(read(store), method).rejects.toBe(error);
    }
  });

  it("TC-API-003-227 opening the Case throws: case_failed with that error, also after an issue, whose commit is still reported", async () => {
    const error = new Error("synthetic Case failure");
    const bad = { ...sealedToken(keyringV1()).row, lookupDigest: new Uint8Array(32) };
    const stored = withToken(bad);
    stored.throws("openCase", error);
    expect(await read(stored)).toEqual({
      answer: { kind: "case_failed", error },
      provisioned: false,
    });
    const issued = createRecordingQrStore();
    issued.queue("provision", { kind: "active", token: bad, created: true });
    issued.throws("openCase", error);
    expect(await read(issued)).toEqual({
      answer: { kind: "case_failed", error },
      provisioned: true,
    });
  });

  it("TC-API-003-227 the answers that carry no payload hold no secret value of the row", async () => {
    const keyring = keyringV1();
    const good = sealedToken(keyring);
    for (const [, , breakRow] of BROKEN_ROWS) {
      const row = breakRow(keyring, good.row);
      const result = await read(withToken(row), keyring);
      expectAbsent(JSON.stringify(result), secretsOf(keyring, good.payload, row), "the answer");
    }
  });
});

describe("TC-API-003-228 the response schema of API-TKT-003 is strict (SPEC-110 §33, §55, DEV-API-003)", () => {
  const valid = () => ({
    ticket_ref: TICKET_REF,
    qr_payload: qrPayloadOf("ENTRY", new Uint8Array(32).fill(7)),
    state: "VALID",
  });
  const accepts = (value: unknown) => entryTicketQrResponseSchema.safeParse(value).success;

  it("TC-API-003-228 accepts exactly ticket_ref, an Entry payload and VALID", () => {
    expect(accepts(valid())).toBe(true);
    const parsed = entryTicketQrResponseSchema.parse(valid());
    expect(Object.keys(parsed).sort()).toEqual(["qr_payload", "state", "ticket_ref"]);
    expectSameQr(parsed.qr_payload, valid().qr_payload);
  });

  it("TC-API-003-228 refuses an extra key, a missing key, another State and a payload that is not an Entry payload", () => {
    const payload = valid().qr_payload;
    const cases: [string, Record<string, unknown>][] = [
      ["key version", { ...valid(), protection_key_version: 1 }],
      ["digest", { ...valid(), lookup_digest: "00" }],
      ["Internal ID", { ...valid(), id: "1" }],
      ["Check-in", { ...valid(), check_in: null }],
      ["USED", { ...valid(), state: "USED" }],
      ["lower-case State", { ...valid(), state: "valid" }],
      ["upper-case reference", { ...valid(), ticket_ref: TICKET_REF.toUpperCase() }],
      ["Karaoke payload", { ...valid(), qr_payload: qrPayloadOf("KARAOKE", new Uint8Array(32)) }],
      ["one character short", { ...valid(), qr_payload: payload.slice(0, -1) }],
      ["one character long", { ...valid(), qr_payload: `${payload}A` }],
      ["trailing newline", { ...valid(), qr_payload: `${payload}\n` }],
      ["prefix", { ...valid(), qr_payload: `x${payload}` }],
      ["null payload", { ...valid(), qr_payload: null }],
    ];
    for (const key of ["ticket_ref", "qr_payload", "state"]) {
      const rest: Record<string, unknown> = { ...valid() };
      delete rest[key];
      cases.push([`without ${key}`, rest]);
    }
    for (const [label, value] of cases) expect(accepts(value), label).toBe(false);
  });
});
