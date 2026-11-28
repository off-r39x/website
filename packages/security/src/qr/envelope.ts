import { createCipheriv, createDecipheriv } from "node:crypto";
import type { QrKeyring } from "../index.ts";
import { QrCryptoError } from "./errors.ts";
import { isQrPurpose, QR_FORMAT_VERSION, QR_RAW_BYTES, type QrPurpose } from "./payload.ts";
import { drawRandom, type QrSecureRandom } from "./random.ts";

const ENVELOPE_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_BYTES = 1 + NONCE_BYTES + QR_RAW_BYTES + TAG_BYTES;
const MAX_TICKET_ID = 2n ** 63n - 1n;
const MAX_VERSION = 2147483647;

export interface QrBinding {
  readonly purpose: QrPurpose;
  readonly ticketInternalId: bigint;
}

/** SEC-QR-007: AAD is UTF-8 `r39x1|<purpose>|<id>|<version>` with unsigned decimals, no leading zeros. */
function aadFor(binding: QrBinding, version: number): Buffer {
  const { purpose, ticketInternalId } = binding;
  if (
    !isQrPurpose(purpose) ||
    typeof ticketInternalId !== "bigint" ||
    ticketInternalId < 1n ||
    ticketInternalId > MAX_TICKET_ID ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > MAX_VERSION
  )
    throw new QrCryptoError("INVALID_ARGUMENT");
  return Buffer.from(
    `${QR_FORMAT_VERSION}|${purpose}|${ticketInternalId.toString(10)}|${version}`,
    "utf8",
  );
}

/** SEC-QR-005: new CSPRNG nonce per encryption. Layout: version(1) nonce(12) ciphertext(32) tag(16). */
export function seal(
  keyring: QrKeyring,
  version: number,
  binding: QrBinding,
  raw: Uint8Array,
  random: QrSecureRandom,
): Uint8Array {
  const aad = aadFor(binding, version);
  const nonce = drawRandom(random, NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyring.keyFor(version).aeadKey, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()]);
  return Uint8Array.from(
    Buffer.concat([Buffer.of(ENVELOPE_VERSION), nonce, ciphertext, cipher.getAuthTag()]),
  );
}

/** SEC-QR-006, SEC-QR-009: allowlisted versions only, no fallback to current, fail closed. */
export function open(
  keyring: QrKeyring,
  binding: QrBinding,
  version: number,
  envelope: unknown,
): Uint8Array {
  const aad = aadFor(binding, version);
  if (!keyring.allowedReadVersions.includes(version))
    throw new QrCryptoError("KEY_VERSION_NOT_ALLOWED");
  if (
    !(envelope instanceof Uint8Array) ||
    envelope.length !== ENVELOPE_BYTES ||
    envelope[0] !== ENVELOPE_VERSION
  )
    throw new QrCryptoError("MALFORMED_ENVELOPE");
  const bytes = Buffer.from(envelope);
  let aeadKey: Uint8Array;
  try {
    aeadKey = keyring.keyFor(version).aeadKey;
  } catch {
    throw new QrCryptoError("KEY_VERSION_NOT_ALLOWED");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", aeadKey, bytes.subarray(1, 1 + NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(ENVELOPE_BYTES - TAG_BYTES));
    const body = bytes.subarray(1 + NONCE_BYTES, ENVELOPE_BYTES - TAG_BYTES);
    return Uint8Array.from(Buffer.concat([decipher.update(body), decipher.final()]));
  } catch {
    throw new QrCryptoError("AUTHENTICATION_FAILED");
  }
}
