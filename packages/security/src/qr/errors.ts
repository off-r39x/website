export type QrCryptoErrorCode =
  | "INVALID_ARGUMENT"
  | "KEY_VERSION_NOT_ALLOWED"
  | "MALFORMED_ENVELOPE"
  | "AUTHENTICATION_FAILED"
  | "RANDOM_SOURCE_FAILURE";

const MESSAGES: Record<QrCryptoErrorCode, string> = {
  INVALID_ARGUMENT: "Invalid QR argument",
  KEY_VERSION_NOT_ALLOWED: "QR key version is not allowed",
  MALFORMED_ENVELOPE: "Malformed QR envelope",
  AUTHENTICATION_FAILED: "QR envelope authentication failed",
  RANDOM_SOURCE_FAILURE: "QR random source failure",
};

/** SEC-QR-001: fixed message per code; never carries a payload, key, nonce, envelope or id. */
export class QrCryptoError extends Error {
  readonly code: QrCryptoErrorCode;
  constructor(code: QrCryptoErrorCode) {
    super(MESSAGES[code]);
    this.name = "QrCryptoError";
    this.code = code;
  }
}
