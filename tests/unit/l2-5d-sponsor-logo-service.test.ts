import { describe, expect, it } from "vitest";
import * as services from "../../apps/api/src/api/services/index.ts";
import {
  createdLogoRow,
  createRecordingSponsorLogoStore,
  LOGO_IMAGE_ORIGINS,
  type LogoCreateResultLike,
  type LogoPublicationResultLike,
  type LogoUpdateResultLike,
  logoRow,
  publishedLogoRow,
  type RecordingSponsorLogoStore,
  ref,
  type SponsorLogoRowLike,
} from "../harness/api/sponsor-logo-admin-rig.ts";

// PR-L2-5d-2 C1 (TC-API-006-207, G1): the application service of API-ADM-CNT-019 / 020 (SPEC-110 §47.1, §41 API-ADM-READ-004,
// SEC-WEB-026, SPEC-160 §36.1). The functions are read from the services namespace by name, so this file compiles before they
// exist and each case fails until PR-L2-5d-2 C4. The service input is the store input without the two functions the service
// supplies (`checkImageOrigin`, `acceptsDetail`); on create, `linkUrl` and `sortOrder` may be absent. No clock, network or
// database.

type Result = { kind: string; status?: number; code?: string; data?: unknown; failure?: string };
type ServiceFunction = (store: unknown, origins: unknown, input: unknown) => Promise<Result>;
const service = (name: "createSponsorLogo" | "updateSponsorLogo"): ServiceFunction => {
  const found = (services as unknown as Record<string, unknown>)[name];
  if (typeof found !== "function") throw new Error(`the services do not export ${name} yet`);
  return found as ServiceFunction;
};

const common = (operationId: string) => ({
  claim: {
    principalProfileRef: ref(0x900),
    operationId,
    keyDigest: new Uint8Array(32).fill(1),
    requestDigest: new Uint8Array(32).fill(2),
  },
  actorProfileRef: ref(0x900),
  audit: { requestId: ref(0x901), operationExecutionId: ref(0x902) },
});
const createInput = (values: Record<string, unknown> = {}) => ({
  ...common("API-ADM-CNT-019"),
  values: {
    displayName: "合成スポンサー 新",
    imageUrl: "https://logos.example.com/new.png",
    ...values,
  },
});
const updateInput = () => ({
  ...common("API-ADM-CNT-020"),
  logoRef: ref(0xa01),
  changes: { linkUrl: null },
  expectedUpdatedAt: logoRow(1).updatedAt,
});

/** The store after the service handed one input to `create` or `update`. */
async function handed(
  operation: "create" | "update",
  origins: readonly string[] | undefined,
): Promise<RecordingSponsorLogoStore> {
  const store = createRecordingSponsorLogoStore([logoRow(1)]);
  if (operation === "create") await service("createSponsorLogo")(store, origins, createInput());
  else await service("updateSponsorLogo")(store, origins, updateInput());
  expect(store.writes()).toBe(1);
  return store;
}
const inputOf = (store: RecordingSponsorLogoStore, operation: "create" | "update") => {
  const input = operation === "create" ? store.createCalls[0] : store.updateCalls[0];
  if (input === undefined) throw new Error("the store was not called");
  return input;
};
const OPERATIONS = ["create", "update"] as const;

describe("TC-API-006-207 (a) checkImageOrigin is an exact origin match against the allowed origins; an invalid setting is misconfigured (SEC-WEB-026, API-ADM-CNT-019, API-ADM-CNT-020)", () => {
  for (const operation of OPERATIONS) {
    it(`TC-API-006-207 (a) ${operation}: the same origin is ok (an upper-case host and :443 normalise to it); a subdomain, a longer host, a prefix, another scheme or port and another host are refused`, async () => {
      const input = inputOf(await handed(operation, LOGO_IMAGE_ORIGINS), operation);
      for (const url of [
        "https://logos.example.com/a.png",
        "https://LOGOS.example.COM/a.png",
        "https://logos.example.com:443/a.png",
        "https://cdn.sponsor.test/a.png",
      ])
        expect(input.checkImageOrigin(url), url).toBe("ok");
      for (const url of [
        "https://a.logos.example.com/a.png",
        "https://logos.example.com.invalid/a.png",
        "https://logos.example/a.png",
        "http://logos.example.com/a.png",
        "https://logos.example.com:8443/a.png",
        "https://other.example.com/a.png",
        "not a url",
      ])
        expect(input.checkImageOrigin(url), url).toBe("origin");
    });

    it(`TC-API-006-207 (a) ${operation}: an empty setting refuses every image and an invalid setting (undefined) is misconfigured`, async () => {
      const empty = inputOf(await handed(operation, []), operation);
      expect(empty.checkImageOrigin("https://logos.example.com/a.png")).toBe("origin");
      const invalid = inputOf(await handed(operation, undefined), operation);
      expect(invalid.checkImageOrigin("https://logos.example.com/a.png")).toBe("misconfigured");
    });
  }
});

describe("TC-API-006-207 (b) acceptsDetail is the response schema of the detail (API-ADM-READ-004 1 and 3)", () => {
  for (const operation of OPERATIONS)
    it(`TC-API-006-207 (b) ${operation}: a valid detail is accepted; an http image, PUBLISHED without published_at, an out-of-range time and a time of year 0000 are refused`, async () => {
      const input = inputOf(await handed(operation, LOGO_IMAGE_ORIGINS), operation);
      expect(input.acceptsDetail(logoRow(1))).toBe(true);
      expect(input.acceptsDetail(publishedLogoRow(2))).toBe(true);
      const invalid: Partial<SponsorLogoRowLike>[] = [
        { imageUrl: "http://logos.example.com/a.png" },
        { linkUrl: "http://www.example.com/a" },
        { state: "PUBLISHED", publishedAt: null },
        { updatedAt: "out-of-range" },
        { createdAt: "0000-01-01T00:00:00.000Z" },
        { sortOrder: -1 },
      ];
      for (const override of invalid)
        expect(input.acceptsDetail(logoRow(1, override)), JSON.stringify(override)).toBe(false);
    });
});

describe("TC-API-006-207 (c) create fills an omitted link_url with null and an omitted sort_order with 0; update passes the changes as they are (API-ADM-CNT-019, API-ADM-CNT-020, SPEC-110 §47.1)", () => {
  it("TC-API-006-207 (c) omitted fields reach the store as linkUrl null and sortOrder 0", async () => {
    const store = createRecordingSponsorLogoStore();
    await service("createSponsorLogo")(store, LOGO_IMAGE_ORIGINS, createInput());
    expect(store.createCalls[0]?.values).toStrictEqual({
      displayName: "合成スポンサー 新",
      imageUrl: "https://logos.example.com/new.png",
      linkUrl: null,
      sortOrder: 0,
    });
    expect(store.createCalls[0]?.claim.operationId).toBe("API-ADM-CNT-019");
  });

  it("TC-API-006-207 (c) a given link_url, null and sort_order reach the store as they are", async () => {
    for (const values of [
      { linkUrl: "https://www.example.com/a", sortOrder: 2147483647 },
      { linkUrl: null, sortOrder: 0 },
    ]) {
      const store = createRecordingSponsorLogoStore();
      await service("createSponsorLogo")(store, LOGO_IMAGE_ORIGINS, createInput(values));
      expect(store.createCalls[0]?.values).toMatchObject(values);
    }
  });

  it("TC-API-006-207 (c) update: an absent field stays absent, and the reference and expectedUpdatedAt are unchanged", async () => {
    const store = await handed("update", LOGO_IMAGE_ORIGINS);
    expect(store.updateCalls[0]?.changes).toStrictEqual({ linkUrl: null });
    expect(store.updateCalls[0]?.expectedUpdatedAt).toBe(logoRow(1).updatedAt);
    expect(store.updateCalls[0]?.logoRef).toBe(ref(0xa01));
  });
});

type Operation = (typeof OPERATIONS)[number];
const TABLE: [readonly Operation[], string, Result][] = [
  [OPERATIONS, "reused", { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" }],
  [OPERATIONS, "origin", { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" }],
  [OPERATIONS, "misconfigured", { kind: "temporary", code: "TEMPORARY_UNAVAILABLE" }],
  [OPERATIONS, "unavailable", { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" }],
  [OPERATIONS, "commit_unknown", { kind: "commit_unknown" }],
  [OPERATIONS, "stored_value_invalid", { kind: "stored_value_invalid" }],
  [["create"], "no_event", { kind: "rejected", code: "STATE_CONFLICT" }],
  [["create"], "multiple_events", { kind: "multiple_events" }],
  [["update"], "conflict", { kind: "rejected", code: "STATE_CONFLICT" }],
  [["update"], "not_found", { kind: "rejected", code: "RESOURCE_NOT_FOUND" }],
];

describe("TC-API-006-207 (d) every status of the store maps to one service result (API-ADM-CNT-019, API-ADM-CNT-020, API-ADM-READ-004, SPEC-160 §36.1)", () => {
  const logo = createdLogoRow({
    displayName: "合成スポンサー 新",
    imageUrl: "https://logos.example.com/new.png",
    linkUrl: null,
    sortOrder: 0,
  });
  const run = async (operation: Operation, result: unknown): Promise<Result> => {
    const store = createRecordingSponsorLogoStore();
    if (operation === "create") {
      store.setCreate(result as LogoCreateResultLike);
      return service("createSponsorLogo")(store, LOGO_IMAGE_ORIGINS, createInput());
    }
    store.setUpdate(result as LogoUpdateResultLike);
    return service("updateSponsorLogo")(store, LOGO_IMAGE_ORIGINS, updateInput());
  };

  it("TC-API-006-207 (d) created is 201; replay, updated and unchanged are 200, each with the record", async () => {
    for (const [operation, status, http] of [
      ["create", "created", 201],
      ["create", "replay", 200],
      ["update", "updated", 200],
      ["update", "unchanged", 200],
      ["update", "replay", 200],
    ] as const)
      expect(await run(operation, { status, logo }), `${operation} ${status}`).toStrictEqual({
        kind: "success",
        status: http,
        data: logo,
      });
  });

  for (const [operations, status, expected] of TABLE)
    for (const operation of operations)
      it(`TC-API-006-207 (d) ${operation}: ${status} is ${expected.kind} ${expected.code ?? ""}`, async () => {
        expect(await run(operation, { status })).toStrictEqual(expected);
      });

  for (const operation of OPERATIONS)
    for (const failure of ["temporary", "unexpected"] as const)
      it(`TC-API-006-207 (d) ${operation}: audit_write_failed (${failure}) stays audit_write_failed with its failure`, async () => {
        expect(await run(operation, { status: "audit_write_failed", failure })).toStrictEqual({
          kind: "audit_write_failed",
          failure,
        });
      });
});

// ---- PR-L2-5d-3 C1 (TC-API-006-207, the publication command of API-ADM-CNT-021): `changeSponsorLogoPublication`, read from the
// services namespace by name, fails until PR-L2-5d-3 C4. The service supplies the three checks (D-28, D-32).

const changePublication = (): ServiceFunction => {
  const found = (services as unknown as Record<string, unknown>).changeSponsorLogoPublication;
  if (typeof found !== "function")
    throw new Error("the services do not export changeSponsorLogoPublication yet");
  return found as ServiceFunction;
};
const publicationInput = (action = "PUBLISH") => ({
  ...common("API-ADM-CNT-021"),
  logoRef: ref(0xa01),
  action,
  expectedUpdatedAt: logoRow(1).updatedAt,
});
const publicationHanded = async (origins: readonly string[] | undefined) => {
  const store = createRecordingSponsorLogoStore([logoRow(1)]);
  await changePublication()(store, origins, publicationInput());
  const input = store.publicationCalls[0];
  if (input === undefined) throw new Error("the store was not called");
  expect(store.writes()).toBe(1);
  return input;
};

describe("TC-API-006-207 the publication service hands the store the command and its three checks (API-ADM-CNT-021, SEC-WEB-026, API-ADM-READ-004, SPEC-110 §47.1)", () => {
  it("TC-API-006-207 publication: the reference, the action, expectedUpdatedAt and the claim reach the store unchanged", async () => {
    for (const action of ["PUBLISH", "UNPUBLISH", "ARCHIVE", "RESTORE_DRAFT"]) {
      const store = createRecordingSponsorLogoStore([logoRow(1)]);
      await changePublication()(store, LOGO_IMAGE_ORIGINS, publicationInput(action));
      expect(store.publicationCalls, action).toHaveLength(1);
      expect(store.publicationCalls[0], action).toMatchObject({
        logoRef: ref(0xa01),
        action,
        expectedUpdatedAt: logoRow(1).updatedAt,
        actorProfileRef: ref(0x900),
        claim: { operationId: "API-ADM-CNT-021" },
      });
    }
  });

  it("TC-API-006-207 publication: checkImageOrigin is the exact origin match, misconfigured for an invalid setting, and acceptsDetail is the response schema", async () => {
    const input = await publicationHanded(LOGO_IMAGE_ORIGINS);
    expect(input.checkImageOrigin("https://LOGOS.example.com:443/a.png")).toBe("ok");
    expect(input.checkImageOrigin("https://a.logos.example.com/a.png")).toBe("origin");
    expect(input.acceptsDetail(logoRow(1))).toBe(true);
    expect(input.acceptsDetail(logoRow(1, { imageUrl: "http://logos.example.com/a.png" }))).toBe(
      false,
    );
    const invalid = await publicationHanded(undefined);
    expect(invalid.checkImageOrigin("https://logos.example.com/a.png")).toBe("misconfigured");
  });

  it("TC-API-006-207 publication: acceptsPublishedValues is the Input rules on the stored values without trimming them: valid values (also no link) are accepted", async () => {
    const input = await publicationHanded(LOGO_IMAGE_ORIGINS);
    for (const row of [
      logoRow(1),
      logoRow(1, { linkUrl: null }),
      logoRow(1, { displayName: "\u{20bb7}".repeat(200) }),
      // The Publication State, the order and the times are not values the Input rules judge.
      publishedLogoRow(2),
    ])
      expect(input.acceptsPublishedValues(row), JSON.stringify(row).slice(0, 200)).toBe(true);
    // The allowed origin is judged by checkImageOrigin, not here.
    expect(
      input.acceptsPublishedValues(logoRow(1, { imageUrl: "https://other.example.com/a.png" })),
    ).toBe(true);
  });

  it("TC-API-006-207 publication: acceptsPublishedValues refuses surrounding spaces in any value, a blank or too long name, a control character and a URL the Input rules refuse", async () => {
    const input = await publicationHanded(LOGO_IMAGE_ORIGINS);
    const refused: Partial<SponsorLogoRowLike>[] = [
      { displayName: " 合成スポンサー" },
      { displayName: "合成スポンサー\u3000" },
      { displayName: "\ufeff合成スポンサー" },
      { displayName: "   " },
      { displayName: "" },
      { displayName: "合成\u0001スポンサー" },
      { displayName: "a".repeat(201) },
      { imageUrl: "https://logos.example.com/a.png " },
      { imageUrl: " https://logos.example.com/a.png" },
      { imageUrl: "http://logos.example.com/a.png" },
      { imageUrl: "https://logos.example.com/a.png?x=1" },
      { linkUrl: " https://www.example.com/a" },
      { linkUrl: "https://www.example.com/a\u3000" },
      { linkUrl: "" },
      { linkUrl: "http://www.example.com/a" },
    ];
    for (const override of refused)
      expect(
        input.acceptsPublishedValues(logoRow(1, override)),
        JSON.stringify(override).slice(0, 100),
      ).toBe(false);
  });
});

const PUBLICATION_TABLE: [string, Result][] = [
  ["reused", { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" }],
  ["not_found", { kind: "rejected", code: "RESOURCE_NOT_FOUND" }],
  ["conflict", { kind: "rejected", code: "STATE_CONFLICT" }],
  ["not_publishable", { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" }],
  ["origin", { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" }],
  ["misconfigured", { kind: "temporary", code: "TEMPORARY_UNAVAILABLE" }],
  ["stored_value_invalid", { kind: "stored_value_invalid" }],
  ["unavailable", { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" }],
  ["commit_unknown", { kind: "commit_unknown" }],
];

describe("TC-API-006-207 every status of changePublication maps to one service result (API-ADM-CNT-021, API-ADM-READ-004, SPEC-160 §36.1)", () => {
  const run = async (result: unknown): Promise<Result> => {
    const store = createRecordingSponsorLogoStore();
    store.setPublication(result as LogoPublicationResultLike);
    return changePublication()(store, LOGO_IMAGE_ORIGINS, publicationInput());
  };

  it("TC-API-006-207 publication: changed and replay are 200 with the record", async () => {
    const logo = publishedLogoRow(2);
    for (const status of ["changed", "replay"])
      expect(await run({ status, logo }), status).toStrictEqual({
        kind: "success",
        status: 200,
        data: logo,
      });
  });

  for (const [status, expected] of PUBLICATION_TABLE)
    it(`TC-API-006-207 publication: ${status} is ${expected.kind} ${expected.code ?? ""}`, async () => {
      expect(await run({ status })).toStrictEqual(expected);
    });

  for (const failure of ["temporary", "unexpected"] as const)
    it(`TC-API-006-207 publication: audit_write_failed (${failure}) stays audit_write_failed with its failure`, async () => {
      expect(await run({ status: "audit_write_failed", failure })).toStrictEqual({
        kind: "audit_write_failed",
        failure,
      });
    });
});
