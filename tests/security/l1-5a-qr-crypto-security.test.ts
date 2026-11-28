import { inspect } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import {
  issueQrTokenMaterial,
  parseQrPayload,
  qrLookupDigestsForRead,
  recoverQrPayload,
} from "../../packages/security/src/index.ts";
import {
  expectQrError,
  type QrCryptoErrorCode,
  qrKeyBytes,
  qrPayloadOf,
  sequenceRandom,
  syntheticQrKeyring,
} from "../harness/qr.ts";

const raw = Buffer.alloc(32, 0x42);
const nonce = Buffer.alloc(12, 0x77);
const payload = qrPayloadOf("ENTRY", raw);
const TICKET_ID = 987654321012n;
const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });

const forms = (bytes: Uint8Array): string[] => {
  const buffer = Buffer.from(bytes);
  return [buffer.toString("hex"), buffer.toString("base64"), buffer.toString("base64url")];
};
/** Everything that must never appear in an error: payload, token, raw, keys, nonce, envelope, Ticket id. */
function forbiddenStrings(envelope: Uint8Array): string[] {
  const keys = [1, 2].flatMap((version) =>
    (["hmac", "aead"] as const).flatMap((kind) => forms(qrKeyBytes(version, kind))),
  );
  return [
    payload,
    payload.split(".")[2] ?? "",
    ...forms(raw),
    ...forms(nonce),
    ...forms(envelope),
    ...keys,
    String(TICKET_ID),
  ];
}

type Material = { protectedTokenMaterial: Uint8Array };
let issued: Material;
let good: {
  purpose: "ENTRY";
  ticketInternalId: bigint;
  protectionKeyVersion: number;
  protectedTokenMaterial: Uint8Array;
};
let tampered: Uint8Array;
beforeAll(() => {
  issued = issueQrTokenMaterial(
    keyring,
    { purpose: "ENTRY", ticketInternalId: TICKET_ID },
    { random: sequenceRandom([raw, nonce]) },
  );
  good = {
    purpose: "ENTRY",
    ticketInternalId: TICKET_ID,
    protectionKeyVersion: 2,
    protectedTokenMaterial: issued.protectedTokenMaterial,
  };
  tampered = new Uint8Array(issued.protectedTokenMaterial);
  tampered[20] = (tampered[20] ?? 0) ^ 0x01;
});

const failures: ReadonlyArray<readonly [QrCryptoErrorCode, () => unknown]> = [
  ["INVALID_ARGUMENT", () => qrLookupDigestsForRead(keyring, `${payload}A`)],
  [
    "INVALID_ARGUMENT",
    () => issueQrTokenMaterial(keyring, { purpose: "ENTRY", ticketInternalId: 0n }),
  ],
  [
    "KEY_VERSION_NOT_ALLOWED",
    () => recoverQrPayload(keyring, { ...good, protectionKeyVersion: 3 }),
  ],
  [
    "MALFORMED_ENVELOPE",
    () =>
      recoverQrPayload(keyring, {
        ...good,
        protectedTokenMaterial: issued.protectedTokenMaterial.subarray(1),
      }),
  ],
  [
    "AUTHENTICATION_FAILED",
    () => recoverQrPayload(keyring, { ...good, protectedTokenMaterial: tampered }),
  ],
  [
    "AUTHENTICATION_FAILED",
    () => recoverQrPayload(keyring, { ...good, ticketInternalId: TICKET_ID + 1n }),
  ],
  [
    "RANDOM_SOURCE_FAILURE",
    () =>
      issueQrTokenMaterial(
        keyring,
        { purpose: "ENTRY", ticketInternalId: TICKET_ID },
        { random: sequenceRandom([raw.subarray(1), nonce]) },
      ),
  ],
];

describe("TC-SEC-QR-001-001 QrCryptoError and parser output leak nothing (SEC-QR-001, OBS-TQR-001, TST-UNT-003)", () => {
  it("sanity: the good inputs recover the payload", () => {
    expect(recoverQrPayload(keyring, good) === payload).toBe(true);
  });

  for (const [code, run] of failures) {
    it(`${code}: message, stack, String, JSON, inspect and own properties carry no secret`, () => {
      const error = expectQrError(run, code);
      expect(error.cause === undefined).toBe(true);
      const rendered = [
        error.message,
        error.stack ?? "",
        String(error),
        JSON.stringify(error),
        inspect(error, { depth: 6, showHidden: true }),
        ...Object.getOwnPropertyNames(error).map((name) => String(Reflect.get(error, name))),
      ];
      for (const secret of forbiddenStrings(issued.protectedTokenMaterial))
        for (const text of rendered) expect(text.includes(secret)).toBe(false);
    });
  }

  it("a rejected parse result contains no part of the input", () => {
    for (const input of [`${payload}A`, payload.replace("r39x1", "r39x2"), payload.slice(0, -1)]) {
      const result = parseQrPayload(input);
      expect(JSON.stringify(result) === '{"ok":false}').toBe(true);
      expect(inspect(result).includes(payload.slice(10, 40))).toBe(false);
    }
  });
});
