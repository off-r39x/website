import { describe, expect, it } from "vitest";
import { parseServerConfig } from "../../packages/config/src/index.ts";
import { parseQrKeyring } from "../../packages/security/src/index.ts";
import { syntheticApiEnv, syntheticWorkerEnv } from "../harness/config/api-env.ts";
import { type QrKeyFills, syntheticQrKeyringEnv } from "../harness/qr.ts";

const QR_VARIABLES = [
  "QR_KEYRING",
  "QR_PROTECTION_CURRENT_VERSION",
  "QR_ALLOWED_READ_VERSIONS",
] as const;

function messageOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : "non-error";
  }
  return undefined;
}

describe("TC-SEC-KEY-006-001 QR keyring Secrets are required by the API and the Reconciliation Worker", () => {
  const twoVersions = syntheticQrKeyringEnv({ current: 2, allowed: [1, 2] });
  const environments = {
    api: (overrides = {}) => syntheticApiEnv(overrides),
    "reconciliation-worker": (overrides = {}) =>
      syntheticWorkerEnv("reconciliation-worker", overrides),
  } as const;

  for (const service of ["api", "reconciliation-worker"] as const) {
    it(`${service}: a missing or empty QR variable fails closed without echoing input`, () => {
      for (const name of QR_VARIABLES) {
        for (const value of [undefined, ""]) {
          const env = environments[service]({ [name]: value });
          expect(messageOf(() => parseServerConfig(service, env))).toBe(
            "Invalid server configuration",
          );
        }
      }
    });

    it(`${service}: a two-version keyring (current 2, allowlist 1,2) is accepted`, () => {
      const config = parseServerConfig(service, environments[service](twoVersions));
      expect(config.qrKeyring.currentVersion).toBe(2);
      expect([...config.qrKeyring.allowedReadVersions]).toEqual([1, 2]);
      expect(config.qrKeyring.keyFor(1).hmacKey.length).toBe(32);
      expect(config.qrKeyring.keyFor(2).aeadKey.length).toBe(32);
    });
  }
});

describe("TC-SEC-KEY-006-002 no key is reused across versions or purposes (SPEC-140 §56, SPEC-180 §27)", () => {
  const parse = (entries: QrKeyFills[]) => {
    const env = syntheticQrKeyringEnv({ current: 2, allowed: [1, 2], entries });
    return () =>
      parseQrKeyring(
        env.QR_KEYRING,
        env.QR_PROTECTION_CURRENT_VERSION,
        env.QR_ALLOWED_READ_VERSIONS,
      );
  };

  it("accepts four pairwise-distinct keys", () => {
    expect(
      parse([
        { version: 1, hmacFill: 0x11, aeadFill: 0x12 },
        { version: 2, hmacFill: 0x21, aeadFill: 0x22 },
      ])(),
    ).toBeTruthy();
  });

  it("rejects an AEAD key of one version equal to the HMAC key of the other", () => {
    expect(
      messageOf(
        parse([
          { version: 1, hmacFill: 0x11, aeadFill: 0x12 },
          { version: 2, hmacFill: 0x21, aeadFill: 0x11 },
        ]),
      ),
    ).toBe("Invalid QR keyring");
    expect(
      messageOf(
        parse([
          { version: 1, hmacFill: 0x11, aeadFill: 0x12 },
          { version: 2, hmacFill: 0x12, aeadFill: 0x22 },
        ]),
      ),
    ).toBe("Invalid QR keyring");
  });

  it("rejects the same HMAC key or the same AEAD key in both versions", () => {
    expect(
      messageOf(
        parse([
          { version: 1, hmacFill: 0x11, aeadFill: 0x12 },
          { version: 2, hmacFill: 0x11, aeadFill: 0x22 },
        ]),
      ),
    ).toBe("Invalid QR keyring");
    expect(
      messageOf(
        parse([
          { version: 1, hmacFill: 0x11, aeadFill: 0x12 },
          { version: 2, hmacFill: 0x21, aeadFill: 0x12 },
        ]),
      ),
    ).toBe("Invalid QR keyring");
  });
});
