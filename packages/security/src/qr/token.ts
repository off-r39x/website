import type { QrKeyring } from "../index.ts";
import { digestFor } from "./digest.ts";
import { open, type QrBinding, seal } from "./envelope.ts";
import { formatQrPayload, QR_RAW_BYTES, type QrPurpose } from "./payload.ts";
import { drawRandom, type QrSecureRandom, systemQrSecureRandom } from "./random.ts";

/** SEC-QR-008: the version is always the keyring's current one; callers cannot choose it. */
export function issueQrTokenMaterial(
  keyring: QrKeyring,
  binding: QrBinding,
  options?: { random?: QrSecureRandom },
): {
  payload: string;
  lookupDigest: Uint8Array;
  protectedTokenMaterial: Uint8Array;
  protectionKeyVersion: number;
} {
  const random = options?.random ?? systemQrSecureRandom;
  const version = keyring.currentVersion;
  const raw = drawRandom(random, QR_RAW_BYTES);
  const payload = formatQrPayload(binding.purpose, raw);
  const protectedTokenMaterial = seal(keyring, version, binding, raw, random);
  return {
    payload,
    lookupDigest: digestFor(keyring, version, payload),
    protectedTokenMaterial,
    protectionKeyVersion: version,
  };
}

/** REL-TQR-002: reopen the stored envelope (allowlisted versions only). */
export function recoverQrPayload(
  keyring: QrKeyring,
  input: {
    purpose: QrPurpose;
    ticketInternalId: bigint;
    protectionKeyVersion: number;
    protectedTokenMaterial: Uint8Array;
  },
): string {
  const raw = open(
    keyring,
    { purpose: input.purpose, ticketInternalId: input.ticketInternalId },
    input.protectionKeyVersion,
    input.protectedTokenMaterial,
  );
  return formatQrPayload(input.purpose, raw);
}
