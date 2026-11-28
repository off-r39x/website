import { createHmac } from "node:crypto";
import type { QrKeyring } from "../index.ts";
import { QrCryptoError } from "./errors.ts";
import { parseQrPayload } from "./payload.ts";

/** SEC-QR-003: HMAC-SHA-256 over the whole payload (UTF-8) with the version's HMAC key. */
export function digestFor(keyring: QrKeyring, version: number, payload: string): Uint8Array {
  const { hmacKey } = keyring.keyFor(version);
  return Uint8Array.from(createHmac("sha256", hmacKey).update(payload, "utf8").digest());
}

/** SEC-QR-004, SEC-QR-009: validate the payload first, then one digest per allowlisted version. */
export function qrLookupDigestsForRead(
  keyring: QrKeyring,
  payload: unknown,
): readonly { version: number; digest: Uint8Array }[] {
  const parsed = parseQrPayload(payload);
  if (!parsed.ok) throw new QrCryptoError("INVALID_ARGUMENT");
  return keyring.allowedReadVersions.map((version) => ({
    version,
    digest: digestFor(keyring, version, parsed.payload),
  }));
}
