import { describe, expect, it } from "vitest";
import * as services from "../../apps/api/src/api/services/index.ts";
import {
  createdLogoRow,
  createRecordingSponsorLogoStore,
  LOGO_IMAGE_ORIGINS,
  type LogoCreateResultLike,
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
        "https://logos.example.co/a.png",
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
