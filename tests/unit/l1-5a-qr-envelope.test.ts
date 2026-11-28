import { createDecipheriv, createHmac } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  issueQrTokenMaterial,
  type QrKeyring,
  recoverQrPayload,
} from "../../packages/security/src/index.ts";
import {
  expectQrError,
  expectSameBytes,
  expectSameQr,
  type QrTestPurpose,
  qrKeyBytes,
  qrPayloadOf,
  sequenceRandom,
  syntheticQrKeyring,
} from "../harness/qr.ts";

const raw = Buffer.alloc(32, 0x42);
const nonce = Buffer.alloc(12, 0x77);

function issue(
  keyring: QrKeyring,
  purpose: QrTestPurpose = "ENTRY",
  ticketInternalId = 5n,
  rawBytes: Uint8Array = raw,
  nonceBytes: Uint8Array = nonce,
) {
  return issueQrTokenMaterial(
    keyring,
    { purpose, ticketInternalId },
    { random: sequenceRandom([rawBytes, nonceBytes]) },
  );
}
function recover(
  keyring: QrKeyring,
  envelope: Uint8Array,
  purpose: QrTestPurpose = "ENTRY",
  ticketInternalId: bigint = 5n,
  protectionKeyVersion = 1,
) {
  return recoverQrPayload(keyring, {
    purpose,
    ticketInternalId,
    protectionKeyVersion,
    protectedTokenMaterial: envelope,
  });
}
/** Independent AES-256-GCM decryption written from SPEC-140 §55, not from the implementation. */
function decryptIndependently(envelope: Uint8Array, version: number, aad: string): Buffer {
  const bytes = Buffer.from(envelope);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    qrKeyBytes(version, "aead"),
    bytes.subarray(1, 13),
    {
      authTagLength: 16,
    },
  );
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(bytes.subarray(45, 61));
  return Buffer.concat([decipher.update(bytes.subarray(13, 45)), decipher.final()]);
}

describe("TC-SEC-QR-005-001 AES-256-GCM envelope layout and nonce (SEC-QR-005, SEC-KEY-009)", () => {
  const keyring = syntheticQrKeyring({ current: 1 });

  it("is 61 bytes: version 1, the injected 12-byte nonce, 32-byte ciphertext, 16-byte tag", () => {
    const { protectedTokenMaterial } = issue(keyring);
    expect(protectedTokenMaterial.length).toBe(61);
    expect(protectedTokenMaterial[0]).toBe(1);
    expectSameBytes(protectedTokenMaterial.subarray(1, 13), nonce);
  });

  it("decrypts independently with the AEAD key and AAD r39x1|ENTRY|5|1 to the raw 32 bytes", () => {
    const { protectedTokenMaterial } = issue(keyring);
    expectSameBytes(decryptIndependently(protectedTokenMaterial, 1, "r39x1|ENTRY|5|1"), raw);
    const karaoke = issue(keyring, "KARAOKE", 9007199254740993n);
    expectSameBytes(
      decryptIndependently(karaoke.protectedTokenMaterial, 1, "r39x1|KARAOKE|9007199254740993|1"),
      raw,
    );
  });

  it("uses a new nonce per encryption: two seals ask for two nonces and differ with different nonces", () => {
    const random = sequenceRandom([raw, nonce, raw, Buffer.alloc(12, 0x78)]);
    const options = { random };
    const first = issueQrTokenMaterial(
      keyring,
      { purpose: "ENTRY", ticketInternalId: 5n },
      options,
    );
    const second = issueQrTokenMaterial(
      keyring,
      { purpose: "ENTRY", ticketInternalId: 5n },
      options,
    );
    expect(random.calls).toEqual([32, 12, 32, 12]);
    expect(
      Buffer.from(first.protectedTokenMaterial).equals(Buffer.from(second.protectedTokenMaterial)),
    ).toBe(false);
  });

  it("does not contain the key bytes", () => {
    const { protectedTokenMaterial } = issue(keyring);
    const bytes = Buffer.from(protectedTokenMaterial);
    expect(bytes.includes(qrKeyBytes(1, "aead"))).toBe(false);
    expect(bytes.includes(qrKeyBytes(1, "hmac"))).toBe(false);
  });
});

describe("TC-SEC-QR-006-001 authentication failure is fail-closed (SEC-QR-006, SEC-QR-010)", () => {
  const keyring = syntheticQrKeyring({ current: 1 });
  let envelope: Uint8Array;
  beforeAll(() => {
    envelope = issue(keyring).protectedTokenMaterial;
  });

  it("round-trips to the original payload", () => {
    expectSameQr(recover(keyring, envelope), qrPayloadOf("ENTRY", raw));
  });

  it("rejects a flipped byte in the nonce, ciphertext and tag", () => {
    for (let index = 1; index < 61; index += 1) {
      const tampered = new Uint8Array(envelope);
      tampered[index] = (tampered[index] ?? 0) ^ 0x01;
      expectQrError(() => recover(keyring, tampered), "AUTHENTICATION_FAILED");
    }
  });

  it("rejects an envelope sealed with another key under the same version number", () => {
    const other = syntheticQrKeyring({
      current: 1,
      entries: [{ version: 1, hmacFill: 0x61, aeadFill: 0x62 }],
    });
    expectQrError(() => recover(other, envelope), "AUTHENTICATION_FAILED");
  });

  it("rejects wrong lengths, non-bytes and a wrong envelope version as malformed", () => {
    for (const bad of [
      envelope.subarray(0, 60),
      new Uint8Array([...envelope, 0]),
      new Uint8Array(0),
      Array.from(envelope),
      "x".repeat(61),
      undefined,
      null,
    ])
      expectQrError(() => recover(keyring, bad as never), "MALFORMED_ENVELOPE");
    for (const first of [0, 2]) {
      const wrong = new Uint8Array(envelope);
      wrong[0] = first;
      expectQrError(() => recover(keyring, wrong), "MALFORMED_ENVELOPE");
    }
  });

  it("still opens a good envelope after failures (the keyring is unchanged)", () => {
    expectQrError(() => recover(keyring, new Uint8Array(61)), "MALFORMED_ENVELOPE");
    expectSameQr(recover(keyring, envelope), qrPayloadOf("ENTRY", raw));
  });
});

describe("TC-SEC-QR-007-001 AAD binds purpose, Ticket and key version (SEC-QR-007)", () => {
  const keyring = syntheticQrKeyring({ current: 1, allowed: [1, 2] });
  let envelope: Uint8Array;
  beforeAll(() => {
    envelope = issue(keyring).protectedTokenMaterial;
  });

  it("fails to open under another purpose, another Ticket or another key version", () => {
    expectQrError(() => recover(keyring, envelope, "KARAOKE", 5n), "AUTHENTICATION_FAILED");
    expectQrError(() => recover(keyring, envelope, "ENTRY", 6n), "AUTHENTICATION_FAILED");
    expectQrError(() => recover(keyring, envelope, "ENTRY", 5n, 2), "AUTHENTICATION_FAILED");
  });

  it("round-trips for KARAOKE as well", () => {
    const karaoke = issue(keyring, "KARAOKE", 5n, Buffer.alloc(32, 0x24));
    expectSameQr(
      recover(keyring, karaoke.protectedTokenMaterial, "KARAOKE", 5n),
      qrPayloadOf("KARAOKE", Buffer.alloc(32, 0x24)),
    );
    expectQrError(
      () => recover(keyring, karaoke.protectedTokenMaterial, "ENTRY", 5n),
      "AUTHENTICATION_FAILED",
    );
  });

  it("rejects an out-of-range Ticket id or key version as an invalid argument", () => {
    for (const id of [0n, -1n, 2n ** 63n, 2n ** 64n, 5 as never, "5" as never])
      expectQrError(() => recover(keyring, envelope, "ENTRY", id), "INVALID_ARGUMENT");
    for (const version of [0, -1, 1.5, 2147483648, Number.NaN, "1" as never])
      expectQrError(() => recover(keyring, envelope, "ENTRY", 5n, version), "INVALID_ARGUMENT");
    for (const id of [0n, -1n, 2n ** 63n])
      expectQrError(() => issue(keyring, "ENTRY", id), "INVALID_ARGUMENT");
    expectQrError(() => recover(keyring, envelope, "OTHER" as never, 5n), "INVALID_ARGUMENT");
  });

  it("accepts the boundary ids 1 and 2^63-1", () => {
    for (const id of [1n, 2n ** 63n - 1n]) {
      const sealed = issue(keyring, "ENTRY", id);
      expectSameQr(
        recover(keyring, sealed.protectedTokenMaterial, "ENTRY", id),
        qrPayloadOf("ENTRY", raw),
      );
    }
  });
});

describe("TC-SEC-QR-008-001 new tokens use the current key version only (SEC-QR-008, INF-SEC-004)", () => {
  const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
  const expected = qrPayloadOf("KARAOKE", raw);

  it("issues with version 2: digest, envelope key and AAD are version 2's", () => {
    const issued = issue(keyring, "KARAOKE", 7n);
    expect(issued.protectionKeyVersion).toBe(2);
    // SPEC-140 §54: the digest is HMAC-SHA-256 over the whole payload with version 2's lookup key.
    const digestWith = (version: number) =>
      createHmac("sha256", qrKeyBytes(version, "hmac")).update(expected, "utf8").digest();
    expectSameBytes(issued.lookupDigest, digestWith(2));
    expect(Buffer.from(issued.lookupDigest).equals(digestWith(1))).toBe(false);
    expectSameBytes(
      decryptIndependently(issued.protectedTokenMaterial, 2, "r39x1|KARAOKE|7|2"),
      raw,
    );
    expect(() =>
      decryptIndependently(issued.protectedTokenMaterial, 1, "r39x1|KARAOKE|7|1"),
    ).toThrow();
  });

  it("recovers the same payload with recoverQrPayload", () => {
    const issued = issue(keyring, "KARAOKE", 7n);
    expectSameQr(
      recoverQrPayload(keyring, {
        purpose: "KARAOKE",
        ticketInternalId: 7n,
        protectionKeyVersion: issued.protectionKeyVersion,
        protectedTokenMaterial: issued.protectedTokenMaterial,
      }),
      expected,
    );
    expectSameQr(issued.payload, expected);
  });

  it("stores neither the payload text nor the raw bytes in the digest or the envelope", () => {
    const issued = issue(keyring, "KARAOKE", 7n);
    for (const stored of [issued.lookupDigest, issued.protectedTokenMaterial]) {
      const bytes = Buffer.from(stored);
      expect(bytes.includes(Buffer.from(issued.payload, "utf8"))).toBe(false);
      expect(bytes.includes(raw)).toBe(false);
      expect(bytes.includes(Buffer.from(raw.toString("base64url"), "utf8"))).toBe(false);
    }
  });
});

describe("TC-SEC-QR-009-001 reads use the allowlist only, never a fallback to current (SEC-QR-009)", () => {
  it("opens version 1 and version 2 envelopes when both are allowlisted", () => {
    const both = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const previous = issue(syntheticQrKeyring({ current: 1, allowed: [1, 2] }));
    const next = issue(both, "ENTRY", 5n, Buffer.alloc(32, 0x24));
    expect(previous.protectionKeyVersion).toBe(1);
    expect(next.protectionKeyVersion).toBe(2);
    expectSameQr(
      recover(both, previous.protectedTokenMaterial, "ENTRY", 5n, 1),
      qrPayloadOf("ENTRY", raw),
    );
    expectSameQr(
      recover(both, next.protectedTokenMaterial, "ENTRY", 5n, 2),
      qrPayloadOf("ENTRY", Buffer.alloc(32, 0x24)),
    );
  });

  it("does not try the current key for a version outside the allowlist", () => {
    // Key K is version 1 here and version 2 (current) there. Opening as "version 1" with the AAD
    // r39x1|ENTRY|5|1 would succeed with K if the implementation fell back to the current key.
    const sealedWithKeyK = issue(
      syntheticQrKeyring({
        current: 1,
        entries: [{ version: 1, hmacFill: 0x31, aeadFill: 0x32 }],
      }),
    );
    const currentOnly = syntheticQrKeyring({
      current: 2,
      entries: [{ version: 2, hmacFill: 0x31, aeadFill: 0x32 }],
    });
    expectQrError(
      () => recover(currentOnly, sealedWithKeyK.protectedTokenMaterial, "ENTRY", 5n, 1),
      "KEY_VERSION_NOT_ALLOWED",
    );
  });

  it("rejects a version that is not allowlisted, such as 3", () => {
    const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const { protectedTokenMaterial } = issue(keyring);
    expectQrError(
      () => recover(keyring, protectedTokenMaterial, "ENTRY", 5n, 3),
      "KEY_VERSION_NOT_ALLOWED",
    );
  });
});
