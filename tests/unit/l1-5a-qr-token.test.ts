import { describe, expect, it } from "vitest";
import { issueQrTokenMaterial } from "../../packages/security/src/index.ts";
import {
  expectSameBytes,
  expectSameQr,
  qrPayloadOf,
  sequenceRandom,
  syntheticQrKeyring,
} from "../harness/qr.ts";

const keyring = syntheticQrKeyring({ current: 1 });
const raw = Buffer.alloc(32, 0x5a);
const nonce = Buffer.alloc(12, 0x33);
const shape = /^r39x1\.(ent|krk)\.[A-Za-z0-9_-]{43}$/;

describe("TC-TQR-TOK-002-001 QR token generation (TQR-TOK-002, TQR-TOK-001)", () => {
  it("builds r39x1.<marker>.<43-char base64url> from the injected 32 random bytes", () => {
    for (const [purpose, marker] of [
      ["ENTRY", "ent"],
      ["KARAOKE", "krk"],
    ] as const) {
      const random = sequenceRandom([raw, nonce]);
      const issued = issueQrTokenMaterial(keyring, { purpose, ticketInternalId: 5n }, { random });
      expect(shape.test(issued.payload)).toBe(true);
      expect(issued.payload.split(".")[1]).toBe(marker);
      expect(issued.payload.length).toBe(53);
      const decoded = Buffer.from(issued.payload.split(".")[2] ?? "", "base64url");
      expect(decoded.length).toBe(32);
      expectSameBytes(decoded, raw);
      expectSameQr(issued.payload, qrPayloadOf(purpose, raw));
    }
  });

  it("requests 32 random bytes for the token, then 12 for the nonce", () => {
    const random = sequenceRandom([raw, nonce]);
    issueQrTokenMaterial(keyring, { purpose: "ENTRY", ticketInternalId: 5n }, { random });
    expect(random.calls).toEqual([32, 12]);
  });

  it("does not put the Ticket's internal id in the payload (same randomness, different id, same payload)", () => {
    const first = issueQrTokenMaterial(
      keyring,
      { purpose: "ENTRY", ticketInternalId: 5n },
      { random: sequenceRandom([raw, nonce]) },
    );
    const second = issueQrTokenMaterial(
      keyring,
      { purpose: "ENTRY", ticketInternalId: 9007199254740993n },
      { random: sequenceRandom([raw, nonce]) },
    );
    expectSameQr(first.payload, second.payload);
  });

  it("returns a 32-byte digest, a 61-byte envelope and the current key version", () => {
    const issued = issueQrTokenMaterial(
      keyring,
      { purpose: "KARAOKE", ticketInternalId: 5n },
      { random: sequenceRandom([raw, nonce]) },
    );
    expect(issued.lookupDigest).toBeInstanceOf(Uint8Array);
    expect(issued.lookupDigest.length).toBe(32);
    expect(issued.protectedTokenMaterial).toBeInstanceOf(Uint8Array);
    expect(issued.protectedTokenMaterial.length).toBe(61);
    expect(issued.protectionKeyVersion).toBe(1);
  });
});
