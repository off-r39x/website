import * as domain from "@off-r39x/domain";
import { describe, expect, it } from "vitest";

// PR-L1-3b C1 (unit): the expires_at that is sent to Stripe for a Checkout Session. SPEC-070 §11 (UCR-070-001): the
// value is the Attempt's provider_request_started_at, cut to whole seconds, plus the 30 minute Session lifetime and a
// 60 second margin (a same-key resend window of 30 s, a last call of 10 s and 20 s of clock difference), so a resend,
// a reconciliation and transaction B all compute the same number. A pure function: no clock, no I/O.
// Plan: ref/planning/20261204-l1-3b-checkout-attempt-repo.md (Test plan, unit; C3a). Written before the implementation:
// until packages/domain/src/checkout-session.ts is exported, every case fails because the names are missing.

const MS = 1_700_000_000_000;

describe("TC-PAY-CHK-007-002 checkoutSessionExpiresAt: the Session expiry derived from the request start (SPEC-070 §11, PAY-CHK-007, UCR-070-001)", () => {
  it("TC-PAY-CHK-007-002 the lifetime is 1800 seconds and the margin is 60 seconds", () => {
    expect(domain.CHECKOUT_SESSION_LIFETIME_SECONDS).toBe(1800);
    expect(domain.CHECKOUT_EXPIRES_AT_MARGIN_SECONDS).toBe(60);
  });

  it("TC-PAY-CHK-007-002 the result is the start second plus 1800 plus 60, and the same input always gives the same value", () => {
    expect(domain.checkoutSessionExpiresAt(MS)).toBe(MS / 1000 + 1800 + 60);
    expect(domain.checkoutSessionExpiresAt(MS)).toBe(domain.checkoutSessionExpiresAt(MS));
    expect(domain.checkoutSessionExpiresAt(0)).toBe(1860);
  });

  it("TC-PAY-CHK-007-002 a start inside the second is cut to the second, so 0.000 and 0.999 give one value and the next millisecond the next", () => {
    expect(domain.checkoutSessionExpiresAt(MS + 999)).toBe(domain.checkoutSessionExpiresAt(MS));
    expect(domain.checkoutSessionExpiresAt(MS + 1000)).toBe(
      domain.checkoutSessionExpiresAt(MS) + 1,
    );
    expect(domain.checkoutSessionExpiresAt(MS - 1)).toBe(domain.checkoutSessionExpiresAt(MS) - 1);
  });

  it("TC-PAY-CHK-007-002 for any start the value is at least the 30 minute lifetime and less than one second over lifetime plus margin (a deterministic sweep)", () => {
    let seed = 20261204;
    for (let index = 0; index < 500; index += 1) {
      seed = (seed * 48271) % 2147483647;
      const ms = MS + (seed % 86_400_000);
      const expiresAtMs = domain.checkoutSessionExpiresAt(ms) * 1000;
      expect(expiresAtMs - ms).toBeGreaterThan(1860 * 1000 - 1000);
      expect(expiresAtMs - ms).toBeLessThanOrEqual(1860 * 1000);
    }
  });

  it("TC-PAY-CHK-007-002 a value that is not a finite non-negative safe integer is a RangeError", () => {
    const bad: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
      "1700000000000",
      null,
      undefined,
    ];
    for (const value of bad)
      expect(() => domain.checkoutSessionExpiresAt(value as number), String(value)).toThrow(
        RangeError,
      );
  });
});
