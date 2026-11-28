import { describe, expect, it, vi } from "vitest";

// Wrap the real node:crypto randomBytes in a spy (TST-DAT-009). The mock applies to this whole file.
const spy = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const randomBytes = (...args: unknown[]) => {
    spy.calls.push(args);
    return (actual.randomBytes as (...a: unknown[]) => Buffer)(...args);
  };
  return { ...actual, randomBytes, default: { ...actual, randomBytes } };
});

import { issueQrTokenMaterial, systemQrSecureRandom } from "../../packages/security/src/index.ts";
import { expectQrError, sequenceRandom, syntheticQrKeyring } from "../harness/qr.ts";

const keyring = syntheticQrKeyring({ current: 1 });
const binding = { purpose: "ENTRY", ticketInternalId: 5n } as const;

describe("TC-DAT-009-001 production randomness is the node:crypto CSPRNG (TST-DAT-009, SEC-QR-005)", () => {
  it("calls randomBytes(32) for the token and randomBytes(12) for the nonce when no port is injected", () => {
    spy.calls.length = 0;
    issueQrTokenMaterial(keyring, binding);
    expect(spy.calls.map((call) => call[0])).toEqual([32, 12]);
  });

  it("systemQrSecureRandom(n) returns n bytes as a Uint8Array", () => {
    for (const length of [12, 32]) {
      const bytes = systemQrSecureRandom(length);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBe(length);
    }
  });

  it("produces distinct payloads across 100 default issuances", () => {
    const payloads = new Set<string>();
    for (let i = 0; i < 100; i += 1) payloads.add(issueQrTokenMaterial(keyring, binding).payload);
    expect(payloads.size).toBe(100);
  });

  it("rejects a port that returns the wrong length or a non-Uint8Array as RANDOM_SOURCE_FAILURE", () => {
    const raw = Buffer.alloc(32, 1);
    const nonce = Buffer.alloc(12, 2);
    const attempts = [
      sequenceRandom([Buffer.alloc(31, 1), nonce]),
      sequenceRandom([raw, Buffer.alloc(11, 2)]),
      () => Array.from(raw) as never,
      () => "x".repeat(32) as never,
      () => undefined as never,
    ];
    for (const random of attempts)
      expectQrError(
        () => issueQrTokenMaterial(keyring, binding, { random }),
        "RANDOM_SOURCE_FAILURE",
      );
  });
});
