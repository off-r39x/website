// Test-only helpers for the QR crypto tests (PR-L1-5a, TST-DAT-009, TST-DAT-010, TST-TQR-001).
// Key bytes are built with Buffer.alloc at run time; no payload literal is ever written in source.
import {
  parseQrKeyring,
  QrCryptoError,
  type QrKeyring,
} from "../../packages/security/src/index.ts";

export const REDACTED_QR = "<redacted-qr>";

export type QrTestPurpose = "ENTRY" | "KARAOKE";
/** Same shape as the production secure-random port: `(byteLength) => bytes`. */
export type QrRandomPort = (byteLength: number) => Uint8Array;

export interface QrKeyFills {
  readonly version: number;
  readonly hmacFill?: number;
  readonly aeadFill?: number;
}

/** Fill value of a synthetic key; unique per version and purpose (up to version 9). */
export function qrKeyFill(version: number, kind: "hmac" | "aead"): number {
  return version * 16 + (kind === "hmac" ? 1 : 2);
}

export function qrKeyBytes(version: number, kind: "hmac" | "aead"): Buffer {
  return Buffer.alloc(32, qrKeyFill(version, kind));
}

export interface QrKeyringOptions {
  readonly current: number;
  /** Allowlist in the order written to the environment variable. Defaults to `[current]`. */
  readonly allowed?: readonly number[];
  /** Entries to put in the keyring. Defaults to one per allowed version. */
  readonly entries?: readonly QrKeyFills[];
}

export function syntheticQrKeyringEnv(options: QrKeyringOptions): {
  QR_KEYRING: string;
  QR_PROTECTION_CURRENT_VERSION: string;
  QR_ALLOWED_READ_VERSIONS: string;
} {
  const allowed = options.allowed ?? [options.current];
  const entries: readonly QrKeyFills[] = options.entries ?? allowed.map((version) => ({ version }));
  return {
    QR_KEYRING: JSON.stringify(
      entries.map((e) => ({
        version: e.version,
        hmacKey: Buffer.alloc(32, e.hmacFill ?? qrKeyFill(e.version, "hmac")).toString("base64"),
        aeadKey: Buffer.alloc(32, e.aeadFill ?? qrKeyFill(e.version, "aead")).toString("base64"),
      })),
    ),
    QR_PROTECTION_CURRENT_VERSION: String(options.current),
    QR_ALLOWED_READ_VERSIONS: allowed.join(","),
  };
}

export function syntheticQrKeyring(options: QrKeyringOptions): QrKeyring {
  const env = syntheticQrKeyringEnv(options);
  return parseQrKeyring(
    env.QR_KEYRING,
    env.QR_PROTECTION_CURRENT_VERSION,
    env.QR_ALLOWED_READ_VERSIONS,
  );
}

/** Builds a payload at run time from 32 raw bytes (TQR-TOK-002 shape). */
export function qrPayloadOf(purpose: QrTestPurpose, raw: Uint8Array): string {
  return [
    "r39x1",
    purpose === "ENTRY" ? "ent" : "krk",
    Buffer.from(raw).toString("base64url"),
  ].join(".");
}

export type SequenceRandom = QrRandomPort & { readonly calls: number[] };

/**
 * Deterministic random port (TST-DAT-009): returns the next chunk on each call and records the requested
 * byte length. Throws when the chunks run out.
 */
export function sequenceRandom(chunks: readonly Uint8Array[]): SequenceRandom {
  let index = 0;
  const calls: number[] = [];
  const port = (byteLength: number): Uint8Array => {
    calls.push(byteLength);
    const chunk = chunks[index];
    index += 1;
    if (chunk === undefined) throw new Error("sequenceRandom exhausted");
    return new Uint8Array(chunk);
  };
  return Object.assign(port, { calls });
}

/** Comparison that never prints the values (TST-DAT-010, TST-TQR-001). */
export function expectSameQr(actual: string, expected: string): void {
  if (actual !== expected) throw new Error(`${REDACTED_QR} mismatch`);
}

export function expectSameBytes(actual: Uint8Array, expected: Uint8Array): void {
  if (Buffer.compare(Buffer.from(actual), Buffer.from(expected)) !== 0)
    throw new Error(`${REDACTED_QR} mismatch`);
}

/** Runs `fn` and returns what it threw, or `undefined` when it did not throw. */
export function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A keyring whose `keyFor` fails the test if a key is read. */
export function keyForbiddenKeyring(base: QrKeyring): QrKeyring {
  return {
    currentVersion: base.currentVersion,
    allowedReadVersions: base.allowedReadVersions,
    keyFor() {
      throw new Error("keyFor must not be called");
    },
  };
}

export type QrCryptoErrorCode =
  | "INVALID_ARGUMENT"
  | "KEY_VERSION_NOT_ALLOWED"
  | "MALFORMED_ENVELOPE"
  | "AUTHENTICATION_FAILED"
  | "RANDOM_SOURCE_FAILURE";

/** Asserts that `fn` throws a QrCryptoError with the given code; returns it. Never prints inputs. */
export function expectQrError(fn: () => unknown, code: QrCryptoErrorCode): QrCryptoError {
  const error = thrownBy(fn);
  if (!(error instanceof QrCryptoError)) throw new Error("expected a QrCryptoError");
  if (error.code !== code) throw new Error(`expected QrCryptoError ${code}, got ${error.code}`);
  return error;
}
