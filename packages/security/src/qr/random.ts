import { randomBytes } from "node:crypto";
import { QrCryptoError } from "./errors.ts";

/** Port for secure randomness (TST-DAT-009); tests may inject a deterministic source. */
export type QrSecureRandom = (byteLength: number) => Uint8Array;

/** SEC-QR-005, TQR-TOK-002: the production source is the node:crypto CSPRNG. */
export const systemQrSecureRandom: QrSecureRandom = (byteLength) =>
  Uint8Array.from(randomBytes(byteLength));

/** Draws exactly `byteLength` bytes from the port or fails closed. */
export function drawRandom(random: QrSecureRandom, byteLength: number): Uint8Array {
  let bytes: unknown;
  try {
    bytes = random(byteLength);
  } catch {
    throw new QrCryptoError("RANDOM_SOURCE_FAILURE");
  }
  if (!(bytes instanceof Uint8Array) || bytes.length !== byteLength)
    throw new QrCryptoError("RANDOM_SOURCE_FAILURE");
  return Uint8Array.from(bytes);
}
