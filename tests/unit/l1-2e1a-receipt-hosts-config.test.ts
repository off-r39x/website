import { describe, expect, it } from "vitest";
import {
  parseServerConfig,
  parseStripeReceiptAllowedHosts,
} from "../../packages/config/src/index.ts";
import { syntheticApiEnv, syntheticWorkerEnv } from "../harness/config/api-env.ts";

// PR-L1-2e-1a C-1a-R (TC-INF-PRV-004-001/002, G1): STRIPE_RECEIPT_ALLOWED_HOSTS (SPEC-180 v2.10.0 §30.1, INF-PRV-004,
// §40; UCR-180-008). Unset or empty is the empty set and the API still starts; a value that is not a JSON array of
// canonical host names is a startup security configuration failure, never echoed and never read as a smaller set.
// Written before parseStripeReceiptAllowedHosts exists, so the file fails with a missing export. Synthetic values only.

type Env = Record<string, string | undefined>;
const parseApi = (overrides: Env) => parseServerConfig("api", syntheticApiEnv(overrides));
const hostsOf = (overrides: Env) => {
  const config = parseApi(overrides);
  if (config.service !== "api") throw new Error("expected the API configuration");
  return config.stripeReceiptAllowedHosts;
};
const json = (value: unknown) => JSON.stringify(value);

describe("STRIPE_RECEIPT_ALLOWED_HOSTS startup parsing (INF-PRV-004)", () => {
  it("TC-INF-PRV-004-001 unset, an empty string and [] are the empty set, and the API configuration is valid", () => {
    for (const raw of [undefined, "", "[]"]) {
      expect(parseStripeReceiptAllowedHosts(raw), String(raw)).toEqual([]);
      const hosts = hostsOf({ STRIPE_RECEIPT_ALLOWED_HOSTS: raw });
      expect(hosts, String(raw)).toEqual([]);
      expect(Object.isFrozen(hosts), String(raw)).toBe(true);
    }
  });

  it("TC-INF-PRV-004-001 a JSON array of canonical host names is read as they are, duplicates merged, frozen", () => {
    const raw = json([
      "receipt.example.test",
      "pay.example.test",
      "receipt.example.test",
      "a-1.b2.test",
    ]);
    expect(parseStripeReceiptAllowedHosts(raw)).toEqual([
      "receipt.example.test",
      "pay.example.test",
      "a-1.b2.test",
    ]);
    const hosts = hostsOf({ STRIPE_RECEIPT_ALLOWED_HOSTS: raw });
    expect(hosts).toEqual(["receipt.example.test", "pay.example.test", "a-1.b2.test"]);
    expect(Object.isFrozen(hosts)).toBe(true);
    expect(parseStripeReceiptAllowedHosts(json(["single"]))).toEqual(["single"]);
  });

  it("TC-INF-PRV-004-001 a canonical name that only ends in a number but is not an address the URL parser reads as IPv4 is not an IP literal, so it is accepted (SPEC-180 §30.1 lists IP literals only; review F-1)", () => {
    // The parser reads none of these as IPv4 (it refuses them as hosts), so they are not IP literals.
    for (const name of ["receipt.example.123", "a.0x", "a.b.c.d.1"])
      expect(parseStripeReceiptAllowedHosts(json([name])), name).toEqual([name]);
  });

  it("TC-INF-PRV-004-002 a value that is not a JSON array of canonical host names is a startup failure, with no fallback and no echo", () => {
    const invalid: Record<string, string> = {
      "not JSON": "receipt.example.test",
      "comma list": "receipt.example.test,pay.example.test",
      "JSON string": json("receipt.example.test"),
      "JSON object": json({ host: "receipt.example.test" }),
      "JSON null": "null",
      "JSON number": "1",
      "number element": json(["receipt.example.test", 1]),
      "null element": json([null]),
      "empty element": json([""]),
      "upper case": json(["Receipt.example.test"]),
      "trailing dot": json(["receipt.example.test."]),
      "empty label": json(["receipt..example.test"]),
      "leading dot": json([".example.test"]),
      scheme: json(["https://receipt.example.test"]),
      port: json(["receipt.example.test:443"]),
      path: json(["receipt.example.test/r"]),
      query: json(["receipt.example.test?x"]),
      fragment: json(["receipt.example.test#x"]),
      userinfo: json(["user@receipt.example.test"]),
      wildcard: json(["*.example.test"]),
      "bare wildcard": json(["*"]),
      ipv4: json(["192.0.2.10"]),
      "short ipv4": json(["127.1"]),
      "hex ipv4": json(["0x7f.1"]),
      ipv6: json(["[2001:db8::1]"]),
      "ipv6 bare": json(["2001:db8::1"]),
      localhost: json(["localhost"]),
      "dot localhost": json(["receipt.localhost"]),
      "dot local": json(["receipt.local"]),
      underscore: json(["receipt_host.example.test"]),
      "non-ASCII": json(["réceipt.example.test"]),
      "punctuation space": json([" receipt.example.test"]),
      "one invalid among valid": json(["receipt.example.test", "localhost"]),
    };
    for (const [name, raw] of Object.entries(invalid)) {
      expect(() => parseStripeReceiptAllowedHosts(raw), name).toThrow();
      let failure: unknown;
      try {
        parseApi({ STRIPE_RECEIPT_ALLOWED_HOSTS: raw });
      } catch (error) {
        failure = error;
      }
      expect(failure, name).toBeInstanceOf(Error);
      expect((failure as Error).message, name).toBe("Invalid server configuration");
      // INF-PRV-004: an invalid value is not written to logs or error responses. The error carries no cause, and a
      // distinctive value is not in its stack (a short one such as "1" also occurs in the stack's line numbers).
      expect((failure as Error).cause, name).toBeUndefined();
      if (raw.length >= 8) expect(String((failure as Error).stack), name).not.toContain(raw);
    }
    for (const raw of Object.values(invalid)) {
      let failure: unknown;
      try {
        parseStripeReceiptAllowedHosts(raw);
      } catch (error) {
        failure = error;
      }
      expect((failure as Error).message, raw).not.toContain(raw);
    }
  });

  it("TC-INF-PRV-004-002 the workers do not read the variable: a value, valid or not, changes nothing and has no setting (plan R-1)", () => {
    for (const service of ["email-worker", "reconciliation-worker"] as const)
      for (const raw of [json(["receipt.example.test"]), "not-json"]) {
        const config = parseServerConfig(
          service,
          syntheticWorkerEnv(service, { STRIPE_RECEIPT_ALLOWED_HOSTS: raw }),
        );
        expect(Object.hasOwn(config, "stripeReceiptAllowedHosts"), `${service} ${raw}`).toBe(false);
      }
  });
});
