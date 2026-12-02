// PR-A C1 (TC-OBS-SEC-010-002): the Security Control that each auth refusal belongs to (SPEC-160 v2.7.0 section 22.2
// OBS-SEC-010, SPEC-110 section 24 / 24.1, SPEC-140 section 15 steps 2 to 6, SEC-AUTH-003). `AuthFailure` carries a
// `control` next to its `kind`; `kind` (and so the HTTP answer) is unchanged. The attribution:
//   - authentication: token verification and the Auth Subject (step 2 / 4), including a JWKS / Auth service failure;
//   - email_verification: the one directory read (step 3): a failed read (OBS-SEC-010 clause 2: the first step that
//     could not be evaluated, SPEC-110 section 24.1), no directory row for the Auth Subject (step 3 judges whether
//     the Identity exists, SPEC-110 section 24.1; UCR-160-004 (2), decision of the user), a directory row that
//     disagrees, the Email not verified;
//   - business_profile: the Profile (step 5): missing, another subject's, a public reference that is not a UUID, a
//     provisioning row that holds a Role but no Profile;
//   - authorization: a Role value that is not STAFF / ADMINISTRATOR (the current Role Assignment, step 6).
// A row that is wrong in both the Profile and the Role is a Profile failure: the Profile is decided first.
// Written before the implementation: `AuthFailure.control` does not exist yet, so this file does not type-check
// until packages/auth adds it (an intended failure); at run time every `control` assertion fails with undefined.
// Synthetic data only; no I/O.
import {
  AuthFailure,
  createJwksKeyResolver,
  createTokenVerifier,
  type PrincipalRecord,
  type PrincipalStore,
  resolvePrincipal,
  resolveProvisioningPrincipal,
} from "@off-r39x/auth";
import { describe, expect, it } from "vitest";

const SUBJECT = "00000000-0000-4000-8000-0000000004a1";
const OTHER_SUBJECT = "00000000-0000-4000-8000-0000000004a2";
const PROFILE_REF = "00000000-0000-4000-8000-0000000004a3";
const IDENTITY = { subject: SUBJECT };

const directory = (emailVerified: unknown = true, authSubject = SUBJECT) =>
  ({ authSubject, emailVerified }) as unknown as NonNullable<PrincipalRecord["directory"]>;
const profile = (authSubject = SUBJECT, publicRef = PROFILE_REF) => ({
  id: "1",
  publicRef,
  authSubject,
});
const storeOf = (row: PrincipalRecord): PrincipalStore => ({ findByAuthSubject: async () => row });
const failingStore: PrincipalStore = {
  findByAuthSubject: async () => {
    throw new Error("synthetic directory failure");
  },
};

async function failureOf(run: () => Promise<unknown>): Promise<AuthFailure> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AuthFailure);
    return error as AuthFailure;
  }
  throw new Error("expected an AuthFailure, but the call returned");
}

type Control = "authentication" | "email_verification" | "business_profile" | "authorization";
const CASES: [label: string, row: PrincipalRecord, kind: AuthFailure["kind"], control: Control][] =
  [
    [
      "the directory row is of another subject",
      { directory: directory(true, OTHER_SUBJECT), profile: null, roles: [] },
      "consistency",
      "email_verification",
    ],
    [
      "emailVerified is not a boolean",
      { directory: directory("yes"), profile: profile(), roles: [] },
      "consistency",
      "email_verification",
    ],
    [
      "the Email is not verified",
      { directory: directory(false), profile: profile(), roles: [] },
      "email",
      "email_verification",
    ],
    [
      "the Email is not verified and there is no Profile (the Profile is not looked at)",
      { directory: directory(false), profile: null, roles: [] },
      "email",
      "email_verification",
    ],
    [
      "there is no Business Profile",
      { directory: directory(true), profile: null, roles: [] },
      "denied",
      "business_profile",
    ],
    [
      "the Profile is of another subject",
      { directory: directory(true), profile: profile(OTHER_SUBJECT), roles: [] },
      "consistency",
      "business_profile",
    ],
    [
      "the Profile's public reference is not a UUID",
      { directory: directory(true), profile: profile(SUBJECT, "not-a-uuid"), roles: [] },
      "consistency",
      "business_profile",
    ],
    [
      "a Role value is not STAFF or ADMINISTRATOR",
      { directory: directory(true), profile: profile(), roles: ["CUSTOMER"] },
      "consistency",
      "authorization",
    ],
    [
      "a valid Role is followed by an invalid one",
      { directory: directory(true), profile: profile(), roles: ["STAFF", "owner"] },
      "consistency",
      "authorization",
    ],
    [
      "the Profile and a Role are both wrong (the Profile is decided first)",
      { directory: directory(true), profile: profile(SUBJECT, "not-a-uuid"), roles: ["CUSTOMER"] },
      "consistency",
      "business_profile",
    ],
    [
      "the Profile is of another subject and a Role is wrong (the Profile is decided first)",
      { directory: directory(true), profile: profile(OTHER_SUBJECT), roles: ["CUSTOMER"] },
      "consistency",
      "business_profile",
    ],
  ];

describe("TC-OBS-SEC-010-002 resolvePrincipal: the control of each refusal (OBS-SEC-010, SPEC-110 section 24.1, SEC-AUTH-003)", () => {
  it("TC-OBS-SEC-010-002 a failed directory read is a database failure of the Email verified check (step 3), the first step that needs the database", async () => {
    const failure = await failureOf(() =>
      resolvePrincipal(IDENTITY, failingStore, { requireVerifiedEmail: true }),
    );
    expect(failure.kind).toBe("database");
    expect(failure.control).toBe("email_verification");
  });

  it("TC-OBS-SEC-010-002 without the Email check, a failed read is still the Email verified check's: step 3 reads the directory either way (SPEC-110 section 24.1)", async () => {
    const failure = await failureOf(() => resolvePrincipal(IDENTITY, failingStore));
    expect(failure.kind).toBe("database");
    expect(failure.control).toBe("email_verification");
  });

  // PR #126 review: step 3 judges whether the Identity exists (SPEC-110 section 24.1), so a directory with no row for
  // the Auth Subject is refused by the Email verified check; the answer (unauthenticated, 401) is unchanged.
  it.each([
    ["with the Email check", { requireVerifiedEmail: true }],
    ["without the Email check", {}],
  ] as const)(
    "TC-OBS-SEC-010-002 no directory row for the Auth Subject (%s) is unauthenticated / email_verification",
    async (_label, options) => {
      const failure = await failureOf(() =>
        resolvePrincipal(IDENTITY, storeOf({ directory: null, profile: null, roles: [] }), options),
      );
      expect(failure.kind).toBe("unauthenticated");
      expect(failure.control).toBe("email_verification");
    },
  );

  it.each(CASES)("TC-OBS-SEC-010-002 %s", async (_label, row, kind, control) => {
    const failure = await failureOf(() =>
      resolvePrincipal(IDENTITY, storeOf(row), { requireVerifiedEmail: true }),
    );
    expect(failure.kind).toBe(kind);
    expect(failure.control).toBe(control);
  });

  it("TC-OBS-SEC-010-002 a resolvable row is not refused", async () => {
    const principal = await resolvePrincipal(
      IDENTITY,
      storeOf({ directory: directory(true), profile: profile(), roles: ["STAFF"] }),
      { requireVerifiedEmail: true },
    );
    expect(principal).toMatchObject({
      subject: SUBJECT,
      profileRef: PROFILE_REF,
      roles: ["STAFF"],
    });
  });
});

describe("TC-OBS-SEC-010-002 resolveProvisioningPrincipal shares the attribution (API-AUTH-003, AR-ID-006)", () => {
  it("TC-OBS-SEC-010-002 a Role without its Profile is a Business Profile inconsistency", async () => {
    const failure = await failureOf(() =>
      resolveProvisioningPrincipal(
        IDENTITY,
        storeOf({ directory: directory(true), profile: null, roles: ["STAFF"] }),
      ),
    );
    expect(failure.kind).toBe("consistency");
    expect(failure.control).toBe("business_profile");
  });

  it("TC-OBS-SEC-010-002 a verified Email with no Profile and no Role is a result, not a refusal", async () => {
    const decision = await resolveProvisioningPrincipal(
      IDENTITY,
      storeOf({ directory: directory(true), profile: null, roles: [] }),
    );
    expect(decision).toEqual({ profile: "missing", subject: SUBJECT });
  });

  it("TC-OBS-SEC-010-002 a failed read, an unverified Email and a directory disagreement belong to the Email verified check", async () => {
    const failed = await failureOf(() => resolveProvisioningPrincipal(IDENTITY, failingStore));
    expect([failed.kind, failed.control]).toEqual(["database", "email_verification"]);
    const unverified = await failureOf(() =>
      resolveProvisioningPrincipal(
        IDENTITY,
        storeOf({ directory: directory(false), profile: null, roles: [] }),
      ),
    );
    expect([unverified.kind, unverified.control]).toEqual(["email", "email_verification"]);
    const mismatch = await failureOf(() =>
      resolveProvisioningPrincipal(
        IDENTITY,
        storeOf({ directory: directory(true, OTHER_SUBJECT), profile: null, roles: [] }),
      ),
    );
    expect([mismatch.kind, mismatch.control]).toEqual(["consistency", "email_verification"]);
    const absent = await failureOf(() =>
      resolveProvisioningPrincipal(
        IDENTITY,
        storeOf({ directory: null, profile: null, roles: [] }),
      ),
    );
    expect([absent.kind, absent.control]).toEqual(["unauthenticated", "email_verification"]);
  });

  it("TC-OBS-SEC-010-002 a wrong Profile or a wrong Role is attributed as for resolvePrincipal", async () => {
    const profileWrong = await failureOf(() =>
      resolveProvisioningPrincipal(
        IDENTITY,
        storeOf({ directory: directory(true), profile: profile(OTHER_SUBJECT), roles: [] }),
      ),
    );
    expect([profileWrong.kind, profileWrong.control]).toEqual(["consistency", "business_profile"]);
    const roleWrong = await failureOf(() =>
      resolveProvisioningPrincipal(
        IDENTITY,
        storeOf({ directory: directory(true), profile: profile(), roles: ["CUSTOMER"] }),
      ),
    );
    expect([roleWrong.kind, roleWrong.control]).toEqual(["consistency", "authorization"]);
  });
});

describe("TC-OBS-SEC-010-002 token verification: the Auth service and JWKS failures are authentication (OBS-SEC-010 clause 2, section 22.2 AUTH_SERVICE_UNAVAILABLE / JWKS_REFRESH_FAILED)", () => {
  const KEY_RESOLVER_HEADER = { alg: "EdDSA", kid: "k1" } as never;
  const TOKEN_PARTS = { payload: "e30", signature: "c2ln" };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwtWith = (header: Record<string, unknown>) =>
    `${encode(header)}.${TOKEN_PARTS.payload}.${TOKEN_PARTS.signature}`;
  const JWKS_URL = "https://auth.example.test/.well-known/jwks.json";

  it("TC-OBS-SEC-010-002 a JWKS refresh that cannot be completed is unavailable / authentication", async () => {
    const resolve = createJwksKeyResolver({
      jwksUrl: JWKS_URL,
      now: () => 1_000_000,
      fetch: (async () => {
        throw new Error("synthetic network failure");
      }) as typeof fetch,
    });
    const failure = await failureOf(async () => resolve(KEY_RESOLVER_HEADER, {} as never));
    expect(failure.kind).toBe("unavailable");
    expect(failure.control).toBe("authentication");
  });

  it("TC-OBS-SEC-010-002 a JWKS endpoint that answers an error status is unavailable / authentication", async () => {
    const resolve = createJwksKeyResolver({
      jwksUrl: JWKS_URL,
      now: () => 1_000_000,
      fetch: (async () => new Response("{}", { status: 503 })) as typeof fetch,
    });
    const failure = await failureOf(async () => resolve(KEY_RESOLVER_HEADER, {} as never));
    expect([failure.kind, failure.control]).toEqual(["unavailable", "authentication"]);
  });

  it("TC-OBS-SEC-010-002 a kid that is not in the refreshed JWKS, and a token without a kid, are unauthenticated / authentication", async () => {
    const resolve = createJwksKeyResolver({
      jwksUrl: JWKS_URL,
      now: () => 1_000_000,
      fetch: (async () => Response.json({ keys: [] })) as typeof fetch,
    });
    const unknownKid = await failureOf(async () => resolve(KEY_RESOLVER_HEADER, {} as never));
    expect([unknownKid.kind, unknownKid.control]).toEqual(["unauthenticated", "authentication"]);
    const noKid = await failureOf(async () => resolve({ alg: "EdDSA" } as never, {} as never));
    expect([noKid.kind, noKid.control]).toEqual(["unauthenticated", "authentication"]);
  });

  it("TC-OBS-SEC-010-002 the verifier maps a key acquisition failure and a malformed token to authentication", async () => {
    const config = { issuer: "https://auth.example.test", audience: "api", jwksUrl: JWKS_URL };
    const keyFailure = createTokenVerifier(config, async () => {
      throw new Error("synthetic key acquisition failure");
    });
    const unavailable = await failureOf(() =>
      keyFailure.verify(jwtWith({ alg: "EdDSA", kid: "k1" })),
    );
    expect([unavailable.kind, unavailable.control]).toEqual(["unavailable", "authentication"]);
    const malformed = await failureOf(() => keyFailure.verify("e30.e30.c2ln"));
    expect([malformed.kind, malformed.control]).toEqual(["unauthenticated", "authentication"]);
  });
});

describe("TC-OBS-SEC-010-002 AuthFailure(kind) without a control: the default (the test doubles of verifiers and stores use it)", () => {
  it.each([
    ["unauthenticated", "authentication"],
    ["unavailable", "authentication"],
    ["email", "email_verification"],
    ["database", "email_verification"],
    ["consistency", "business_profile"],
    ["denied", "authorization"],
  ] as const)("TC-OBS-SEC-010-002 new AuthFailure(%s) has the control %s", (kind, control) => {
    const failure = new AuthFailure(kind);
    expect(failure.kind).toBe(kind);
    expect(failure.control).toBe(control);
    expect(failure.message).toBe(kind);
  });

  it("TC-OBS-SEC-010-002 a control given as the second argument wins over the default, and kind is kept", () => {
    const failure = new AuthFailure("consistency", "authorization");
    expect(failure.kind).toBe("consistency");
    expect(failure.control).toBe("authorization");
    expect(new AuthFailure("denied", "business_profile").control).toBe("business_profile");
  });
});
