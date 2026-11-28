import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issueQrTokenMaterial, qrLookupDigestsForRead } from "../../packages/security/src/index.ts";
import {
  expectQrError,
  expectSameBytes,
  keyForbiddenKeyring,
  qrKeyBytes,
  qrPayloadOf,
  sequenceRandom,
  syntheticQrKeyring,
} from "../harness/qr.ts";

const raw = Buffer.alloc(32, 0x42);
const entry = qrPayloadOf("ENTRY", raw);
const karaoke = qrPayloadOf("KARAOKE", raw);
// HMAC-SHA-256 of the whole payload (UTF-8) keyed with the version 1 HMAC key (fill 0x11) for raw fill 0x42.
const KNOWN_ENTRY_HEX = "4b93d48803d686ca052deaf521b22d7003eab984bc054e2f2adfa4bcdd5883dc";
const KNOWN_KARAOKE_HEX = "87a67b8f854e6e351b0b127ebafe714eaab6f7e7b3f308145a7dd595723a65d4";

function hmac(key: Uint8Array, message: string): Buffer {
  return createHmac("sha256", key).update(message, "utf8").digest();
}
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("TC-SEC-QR-003-001 lookup digest is a keyed HMAC-SHA-256 of the whole payload", () => {
  const keyring = syntheticQrKeyring({ current: 1 });

  it("equals HMAC-SHA-256(hmacKey, UTF-8 payload) and the known value, 32 bytes", () => {
    const [entryDigest] = qrLookupDigestsForRead(keyring, entry);
    const [karaokeDigest] = qrLookupDigestsForRead(keyring, karaoke);
    if (!entryDigest || !karaokeDigest) throw new Error("expected one digest per payload");
    expect(entryDigest.version).toBe(1);
    expect(entryDigest.digest.length).toBe(32);
    expectSameBytes(entryDigest.digest, hmac(qrKeyBytes(1, "hmac"), entry));
    expect(hex(entryDigest.digest)).toBe(KNOWN_ENTRY_HEX);
    expect(hex(karaokeDigest.digest)).toBe(KNOWN_KARAOKE_HEX);
  });

  it("is the digest that issuance returns for the payload", () => {
    const issued = issueQrTokenMaterial(
      keyring,
      { purpose: "ENTRY", ticketInternalId: 5n },
      { random: sequenceRandom([raw, Buffer.alloc(12, 1)]) },
    );
    expectSameBytes(issued.lookupDigest, hmac(qrKeyBytes(1, "hmac"), entry));
  });

  it("is deterministic, and differs by purpose and by key", () => {
    const again = syntheticQrKeyring({ current: 1 });
    const a = qrLookupDigestsForRead(keyring, entry)[0]?.digest;
    const b = qrLookupDigestsForRead(again, entry)[0]?.digest;
    const other = qrLookupDigestsForRead(keyring, karaoke)[0]?.digest;
    const otherKey = qrLookupDigestsForRead(syntheticQrKeyring({ current: 2 }), entry)[0]?.digest;
    if (!a || !b || !other || !otherKey) throw new Error("missing digest");
    expectSameBytes(a, b);
    expect(hex(a) === hex(other)).toBe(false);
    expect(hex(a) === hex(otherKey)).toBe(false);
  });

  it("is not computed with the AEAD key or over the token alone", () => {
    const digest = qrLookupDigestsForRead(keyring, entry)[0]?.digest;
    if (!digest) throw new Error("missing digest");
    expect(hex(digest) === hex(hmac(qrKeyBytes(1, "aead"), entry))).toBe(false);
    expect(hex(digest) === hex(hmac(qrKeyBytes(1, "hmac"), entry.split(".")[2] ?? ""))).toBe(false);
  });
});

describe("TC-SEC-QR-004-001 digests for every readable key version (SEC-QR-004, SEC-QR-009)", () => {
  it("returns one digest per allowlisted version in allowlist order, each matching its own HMAC key", () => {
    const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const digests = qrLookupDigestsForRead(keyring, entry);
    expect(digests.map((d) => d.version)).toEqual([1, 2]);
    for (const { version, digest } of digests)
      expectSameBytes(digest, hmac(qrKeyBytes(version, "hmac"), entry));
    const reversed = syntheticQrKeyring({ current: 2, allowed: [2, 1] });
    expect(qrLookupDigestsForRead(reversed, entry).map((d) => d.version)).toEqual([2, 1]);
  });

  it("returns a single digest when only one version is readable", () => {
    const keyring = syntheticQrKeyring({ current: 1 });
    expect(qrLookupDigestsForRead(keyring, entry).map((d) => d.version)).toEqual([1]);
  });

  it("rejects a malformed payload before any key is read", () => {
    const guarded = keyForbiddenKeyring(syntheticQrKeyring({ current: 2, allowed: [1, 2] }));
    for (const bad of [
      "not-a-qr",
      `${entry}A`,
      entry.slice(0, -1),
      "A".repeat(4096),
      entry.replace("r39x1", "r39x2"),
      undefined,
      42,
    ])
      expectQrError(() => qrLookupDigestsForRead(guarded, bad as never), "INVALID_ARGUMENT");
  });
});
