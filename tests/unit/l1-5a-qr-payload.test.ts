import { describe, expect, it } from "vitest";
import { parseQrPayload } from "../../packages/security/src/index.ts";
import { expectSameQr, qrPayloadOf } from "../harness/qr.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const raw = Buffer.alloc(32, 0x42);
const token = raw.toString("base64url");

/** Same token with a non-zero remainder in the last character's two unused bits. */
function nonCanonicalToken(): string {
  const last = ALPHABET.indexOf(token.slice(-1));
  return token.slice(0, -1) + ALPHABET[last | 1];
}
function isRejected(input: unknown): boolean {
  const result = parseQrPayload(input);
  return result.ok === false && Object.keys(result).length === 1;
}

describe("TC-TQR-TOK-003-001 QR payload parser (SPEC-080 §20 steps 1-6)", () => {
  it("accepts canonical ent and krk payloads and returns the purpose and the payload", () => {
    for (const [purpose, marker] of [
      ["ENTRY", "ent"],
      ["KARAOKE", "krk"],
    ] as const) {
      const payload = qrPayloadOf(purpose, raw);
      expect(payload.length).toBe(53);
      expect(payload.startsWith(`r39x1.${marker}.`)).toBe(true);
      const result = parseQrPayload(payload);
      if (!result.ok) throw new Error("<redacted-qr> was rejected");
      expect(result.purpose).toBe(purpose);
      expectSameQr(result.payload, payload);
    }
  });

  it("rejects non-strings without throwing", () => {
    for (const input of [undefined, null, 123, {}, ["x"], Buffer.from("x"), new String("x")])
      expect(isRejected(input)).toBe(true);
  });

  it("rejects lengths other than 53 and oversized input before any pattern work", () => {
    const base = qrPayloadOf("ENTRY", raw);
    expect(isRejected(base.slice(0, -1))).toBe(true);
    expect(isRejected(`${base}A`)).toBe(true);
    expect(isRejected("A".repeat(4096))).toBe(true);
    expect(isRejected(`${base}${"A".repeat(4096)}`)).toBe(true);
    expect(isRejected("")).toBe(true);
  });

  it("rejects the wrong number of segments", () => {
    expect(isRejected(`r39x1.${"A".repeat(47)}`)).toBe(true);
    expect(isRejected(`r39x1.ent.${token.slice(0, -2)}.x`)).toBe(true);
    expect(isRejected(`r39x1.ent.${token.slice(0, -4)}.x.y`)).toBe(true);
  });

  it("rejects unknown or differently cased versions", () => {
    for (const version of ["r39x2", "R39X1", "r39x0", "r39x", "r39x11"])
      expect(isRejected([version, "ent", token].join("."))).toBe(true);
  });

  it("rejects unknown or differently cased purpose markers", () => {
    for (const marker of ["ENT", "kar", "", "ENTRY", "ent "])
      expect(isRejected(["r39x1", marker, token].join("."))).toBe(true);
  });

  it("rejects tokens that are not canonical base64url of 32 bytes", () => {
    for (const bad of ["+", "/", "="])
      expect(isRejected(["r39x1", "ent", bad + token.slice(1)].join("."))).toBe(true);
    expect(isRejected(["r39x1", "ent", nonCanonicalToken()].join("."))).toBe(true);
    expect(isRejected(["r39x1", "krk", nonCanonicalToken()].join("."))).toBe(true);
    expect(isRejected(["r39x1", "ent", token.slice(0, 42)].join("."))).toBe(true);
    expect(isRejected(["r39x1", "ent", `${token}A`].join("."))).toBe(true);
  });

  it("never returns the input or a reason for a rejection", () => {
    const input = ["r39x1", "ent", nonCanonicalToken()].join(".");
    const text = JSON.stringify(parseQrPayload(input));
    expect(text.includes(nonCanonicalToken())).toBe(false);
    expect(text === '{"ok":false}').toBe(true);
  });
});
