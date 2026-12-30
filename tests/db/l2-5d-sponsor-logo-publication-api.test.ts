// PR-L2-5d-3 C1 (TC-API-006-005, the 021 cases of TC-API-006-006 and TC-API-006-507; G3/G4 on a real PostgreSQL 17):
// API-ADM-CNT-021 (POST /api/v1/admin/sponsor-logos/{logo_ref}/publication), SPEC-110 §47.1 ("Preconditions", "Ordering",
// "Allowed origin setting", `published_at`, "DB / Audit"), SPEC-030 §8.2, on createApp with the Sponsor Logo repository on the
// app_api_runtime role (verified TLS), the in-memory rate limit and a stub Principal source that names a real Business Profile
// as an Administrator. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data
// only. Written before the route and `changePublication` exist, so each case fails until PR-L2-5d-3 C3 / C4.
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTES } from "../../apps/api/src/api/routes.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  LOGO_KEY,
  LOGO_PUBLICATION_ACTIONS,
  LOGO_PUBLICATION_TARGETS,
  LOGO_STATES,
  type LogoDbAppOptions,
  type LogoPublicationAction,
  logoDbApp,
  OTHER_LOGO_KEY,
  publicationBody,
  ref,
} from "../harness/api/sponsor-logo-admin-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { setRecordTimes } from "../harness/db/idempotency.ts";
import { insertEvent, resetPublicContent } from "../harness/db/public-content-rows.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import {
  giveRole,
  resetRoleWorld,
  roleAuditRows,
  roleRecords,
  type SeededProfile,
  seedMember,
} from "../harness/db/role-assignment-fixtures.ts";
import {
  auditText,
  type LogoStateName,
  logoAuditSharesTransaction,
  type StoredLogo,
  seedLogo,
  setLogoColumn,
  setLogoTime,
  storedLogos,
  wireLogo,
} from "../harness/db/sponsor-logo-admin-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const EVENT_REF = ref(0xe01);
const TARGET = ref(0xa01);
/** An instant with microseconds, far enough from the transaction times of the test to be told apart in the Audit text. */
const SEEDED_AT = "2026-11-02T00:00:00.123456Z";

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;
let actor: SeededProfile;
let eventId: string;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  const ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  await resetPublicContent(admin);
  await resetRoleWorld(admin);
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  actor = await seedMember(admin);
  await giveRole(admin, actor, "ADMINISTRATOR");
  eventId = await insertEvent(admin, { ref: EVENT_REF });
});

type AppOptions = Partial<Pick<LogoDbAppOptions, "sponsorImageOrigins">>;
/** A fresh app (and so a fresh rate limit) for every request. */
const app = (options: AppOptions = {}) =>
  logoDbApp({
    sponsorLogos: dbPackage.createSponsorLogoAdminRepository(runtime.pool),
    capabilityDenials: dbPackage.createCapabilityDenialRepository(runtime.pool),
    actor,
    ...options,
  });

const seed = (state: LogoStateName, logoRef = TARGET, sortOrder = 1) =>
  seedLogo(admin, eventId, { ref: logoRef, sortOrder, state, updatedAt: SEEDED_AT });
const rowOf = async (logoRef = TARGET): Promise<StoredLogo> => {
  const row = (await storedLogos(admin)).find((logo) => logo.ref === logoRef);
  if (row === undefined) throw new Error("no such Logo");
  return row;
};
/** One command with the current `updated_at` of the row. */
const change = async (
  action: LogoPublicationAction,
  key = LOGO_KEY,
  options: AppOptions = {},
  logoRef = TARGET,
) =>
  app(options).publication(logoRef, publicationBody(action, (await rowOf(logoRef)).updatedAt), key);
const dataOf = async (res: Response) => {
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return ((await res.json()) as { data: ReturnType<typeof wireLogo> }).data;
};
const expectRejected = async (res: Response, status: number, code: string) => {
  expect(res.status).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const body = (await res.json()) as { data?: unknown; error: { code: string; details: unknown } };
  expect(body.error).toMatchObject({ code, details: null });
  expect(body).not.toHaveProperty("data");
};
/** The request changes nothing: not a row, not `updated_at`, not a record, not an Audit Event. */
const unchangedBy = async <T>(work: () => Promise<T>): Promise<T> => {
  const before = await fingerprintAllTables(admin);
  const result = await work();
  expect(await fingerprintAllTables(admin)).toEqual(before);
  return result;
};
const audits = () => roleAuditRows(admin, ["API-ADM-CNT-021"]);
const commonAudit = (logoRef: string) => ({
  audit_event_type: "PRIVILEGED_OPERATION",
  actor_type: "ADMINISTRATOR",
  actor_ref: actor.ref,
  effective_role: "ADMINISTRATOR",
  capability: "public_content.manage",
  operation_id: "API-ADM-CNT-021",
  target_type: "PUBLIC_CONTENT",
  target_ref: logoRef,
  precondition_result: "PASSED",
  transport_idempotency_fp: null,
  safe_change_summary: {},
  audit_result: "COMMITTED",
  times_equal: true,
});

const ALLOWED = LOGO_PUBLICATION_ACTIONS.flatMap((action) =>
  LOGO_STATES.flatMap((state) => {
    const target = LOGO_PUBLICATION_TARGETS[action][state];
    return target === undefined ? [] : [[action, state, target] as const];
  }),
);
const REFUSED = LOGO_PUBLICATION_ACTIONS.flatMap((action) =>
  LOGO_STATES.filter((state) => LOGO_PUBLICATION_TARGETS[action][state] === undefined).map(
    (state) => [action, state] as const,
  ),
);

describe("TC-API-006-005 API-ADM-CNT-021 moves a Sponsor Logo along the allowed transitions only, with one Audit Event in the same transaction, and judges the stored values before PUBLISH (API-ADM-CNT-021, SPEC-030 §8.2, SPEC-110 §47.1, DB-SAL-002, DB-TIM-004, OBS-AUD-006, OBS-AUD-007)", () => {
  it("TC-API-006-005 (a0) the table of this test is five allowed pairs and seven refused ones", () => {
    expect(ALLOWED).toHaveLength(5);
    expect(REFUSED).toHaveLength(7);
  });

  for (const [action, from, to] of ALLOWED)
    it(`TC-API-006-005 (a) ${action} on ${from} is 200 with the ${to} detail: updated_at moves forward, published_at is ${action === "PUBLISH" ? "set" : "kept"}, one COMMITTED Audit Event of before ${from} and after ${to} with no name, URL or key`, async () => {
      await seed(from);
      const before = await rowOf();
      const res = await change(action);
      const data = await dataOf(res);
      const after = await rowOf();
      expect(data).toEqual(wireLogo(after));
      expect(after).toEqual({
        ...before,
        state: to,
        updatedAt: after.updatedAt,
        updatedAtMicro: after.updatedAtMicro,
        publishedAt: after.publishedAt,
        publishedAtMicro: after.publishedAtMicro,
      });
      expect(after.updatedAtMicro > before.updatedAtMicro).toBe(true);
      if (action === "PUBLISH") {
        expect(after.publishedAtMicro).not.toBeNull();
        expect(after.publishedAtMicro).not.toBe(before.publishedAtMicro);
      } else expect(after.publishedAtMicro).toBe(before.publishedAtMicro);

      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        ...commonAudit(TARGET),
        before_state: from,
        after_state: to,
        changed_fields: action === "PUBLISH" ? ["state", "published_at"] : ["state"],
        request_id: res.headers.get("X-Request-Id"),
      });
      const text = await auditText(admin);
      for (const value of [before.displayName, "example.com", LOGO_KEY, SEEDED_AT.slice(0, 23)])
        expect(text, value).not.toContain(value);
      const records = await roleRecords(admin, "API-ADM-CNT-021");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        principal_profile_ref: actor.ref,
        result_ref_type: "SPONSOR_LOGO",
        result_refs: [TARGET],
      });
    });

  for (const [action, state] of REFUSED)
    it(`TC-API-006-005 (b) ${action} on ${state} is 409 STATE_CONFLICT: no row, record or Audit Event changes`, async () => {
      await seed(state);
      await unchangedBy(async () => {
        await expectRejected(await change(action), 409, "STATE_CONFLICT");
      });
    });

  it("TC-API-006-005 (b) a second PUBLISH under another key is 409 (the Logo is already PUBLISHED: there is no NOOP), with the current and with the old expected_updated_at", async () => {
    await seed("DRAFT");
    await dataOf(await change("PUBLISH"));
    await unchangedBy(async () => {
      await expectRejected(await change("PUBLISH", OTHER_LOGO_KEY), 409, "STATE_CONFLICT");
      await expectRejected(
        await app().publication(
          TARGET,
          publicationBody("PUBLISH", `${SEEDED_AT.slice(0, 23)}Z`),
          OTHER_LOGO_KEY,
        ),
        409,
        "STATE_CONFLICT",
      );
    });
  });

  it("TC-API-006-005 (c) an ARCHIVED Logo is not published: 409; RESTORE_DRAFT then PUBLISH succeeds", async () => {
    await seed("ARCHIVED");
    await unchangedBy(async () => {
      await expectRejected(await change("PUBLISH"), 409, "STATE_CONFLICT");
    });
    await dataOf(await change("RESTORE_DRAFT", OTHER_LOGO_KEY));
    expect((await dataOf(await change("PUBLISH", "synthetic-logo-key-0005c"))).state).toBe(
      "PUBLISHED",
    );
  });

  const UNPUBLISHABLE: [string, "display_name" | "image_url" | "link_url", string][] = [
    ["a name with a leading space", "display_name", " 合成スポンサー"],
    ["a name with a trailing ideographic space", "display_name", "合成スポンサー\u3000"],
    ["a name of spaces only", "display_name", "   "],
    ["a name with a control character", "display_name", "合成\u0001スポンサー"],
    ["an image_url with a trailing space", "image_url", "https://logos.example.com/a.png "],
    ["a link_url with a leading space", "link_url", " https://www.example.com/a"],
  ];
  for (const [label, column, value] of UNPUBLISHABLE)
    it(`TC-API-006-005 (d) PUBLISH of a stored row with ${label} (written outside the API) is 422 DOMAIN_RULE_VIOLATION and changes nothing; the stored value is not repaired; ARCHIVE is not affected`, async () => {
      await seed("DRAFT");
      await setLogoColumn(admin, TARGET, column, value);
      await unchangedBy(async () => {
        await expectRejected(await change("PUBLISH"), 422, "DOMAIN_RULE_VIOLATION");
      });
      expect((await dataOf(await change("ARCHIVE", OTHER_LOGO_KEY))).state).toBe("ARCHIVED");
    });

  it("TC-API-006-005 (e) published_at is the transaction time of PUBLISH, kept by UNPUBLISH, ARCHIVE and RESTORE_DRAFT, and set again by the next PUBLISH", async () => {
    await seed("DRAFT");
    await dataOf(await change("PUBLISH", "synthetic-logo-key-0005e1"));
    expect(await logoAuditSharesTransaction(admin, TARGET, "published_at", "API-ADM-CNT-021")).toBe(
      true,
    );
    const first = (await rowOf()).publishedAtMicro as string;
    expect(first).not.toBeNull();
    for (const [index, action] of (["UNPUBLISH", "ARCHIVE", "RESTORE_DRAFT"] as const).entries()) {
      await dataOf(await change(action, `synthetic-logo-key-0005e${index + 2}`));
      expect((await rowOf()).publishedAtMicro, action).toBe(first);
    }
    await dataOf(await change("PUBLISH", "synthetic-logo-key-0005e5"));
    expect((await rowOf()).publishedAtMicro?.localeCompare(first)).toBe(1);
    expect(await audits()).toHaveLength(5);
  });

  it("TC-API-006-005 (f) there is no hard delete: the runtime role has no DELETE on app.sponsor_logos, no DELETE route of a Logo exists, and ARCHIVE keeps the row", async () => {
    await seed("DRAFT");
    await dataOf(await change("ARCHIVE"));
    expect(await storedLogos(admin)).toHaveLength(1);
    const { rows } = await admin.query(
      "SELECT has_table_privilege('app_api_runtime','app.sponsor_logos','DELETE') AS allowed",
    );
    expect(rows[0].allowed).toBe(false);
    expect(
      ROUTES.filter(
        (route) =>
          route.path.startsWith("/api/v1/admin/sponsor-logos") && route.method === "DELETE",
      ),
    ).toEqual([]);
  });

  it("TC-API-006-005 (g) after a 409 the Administrator reads the Logo again (018) and the command with the new expected_updated_at succeeds", async () => {
    await seed("DRAFT");
    await unchangedBy(async () => {
      await expectRejected(
        await app().publication(TARGET, publicationBody("PUBLISH", "2020-01-01T00:00:00.000Z")),
        409,
        "STATE_CONFLICT",
      );
    });
    const read = await dataOf(await app().get(TARGET));
    const data = await dataOf(
      await app().publication(TARGET, publicationBody("PUBLISH", read.updated_at), OTHER_LOGO_KEY),
    );
    expect(data.state).toBe("PUBLISHED");
  });

  it("TC-API-006-005 (h) an unknown logo_ref is 404 RESOURCE_NOT_FOUND and writes nothing", async () => {
    await seed("DRAFT");
    await unchangedBy(async () => {
      await expectRejected(
        await app().publication(ref(0xaff), publicationBody("PUBLISH")),
        404,
        "RESOURCE_NOT_FOUND",
      );
    });
  });

  for (const [action, state] of [
    ["PUBLISH", "DRAFT"],
    ["ARCHIVE", "DRAFT"],
    ["UNPUBLISH", "DRAFT"],
    ["RESTORE_DRAFT", "ARCHIVED"],
  ] as const)
    it(`TC-API-006-005 (j) ${action} on a ${state} row whose published_at is out of range is 500 INTERNAL_ERROR, judged right after the lock: not a repair and not a 409, with no row, record or Audit Event changed (API-ADM-READ-004)`, async () => {
      await seed(state);
      const current = (await rowOf()).updatedAt;
      await setLogoTime(admin, TARGET, "published_at", "10000-01-01 00:00:00+00");
      await unchangedBy(async () => {
        await expectRejected(
          await app().publication(TARGET, publicationBody(action, current)),
          500,
          "INTERNAL_ERROR",
        );
      });
    });

  it("TC-API-006-005 (i) the command does not judge the number of Events: with two Events it is 200", async () => {
    await seed("DRAFT");
    await insertEvent(admin, { ref: ref(0xe02), name: "Synthetic Event B" });
    await dataOf(await change("PUBLISH"));
  });
});

describe("TC-API-006-006 (021) PUBLISH judges the stored image against the current allowed origins; an invalid setting stops PUBLISH only (SEC-WEB-026, SPEC-110 §47.1 Allowed origin setting)", () => {
  /** An image the default allowlist accepts, and a link on a host outside it (the link is never judged against the setting). */
  const seedPublishable = async () => {
    await seed("DRAFT");
    await setLogoColumn(admin, TARGET, "link_url", "https://sponsor.invalid/secret-link");
  };

  for (const [label, sponsorImageOrigins, status, code] of [
    [
      "an image outside the allowed origins",
      ["https://cdn.sponsor.test"],
      422,
      "DOMAIN_RULE_VIOLATION",
    ],
    ["an empty setting", [], 422, "DOMAIN_RULE_VIOLATION"],
    ["an invalid setting", undefined, 503, "TEMPORARY_UNAVAILABLE"],
  ] as const)
    it(`TC-API-006-006 PUBLISH with ${label} is ${status} ${code} and writes no row, record or Audit Event`, async () => {
      await seedPublishable();
      await unchangedBy(async () => {
        await expectRejected(
          await change("PUBLISH", LOGO_KEY, { sponsorImageOrigins }),
          status,
          code,
        );
      });
    });

  it("TC-API-006-006 PUBLISH with a link_url outside the allowed origins succeeds, and no name, URL or host reaches the Audit Event or the log", async () => {
    await seedPublishable();
    const before = await rowOf();
    const server = app();
    await dataOf(await server.publication(TARGET, publicationBody("PUBLISH", before.updatedAt)));
    const text = `${await auditText(admin)}\n${server.lines.join("\n")}`;
    for (const value of [before.displayName, "sponsor.invalid", "secret-link", "logos.example"])
      expect(text, value).not.toContain(value);
  });

  for (const [action, from] of [
    ["UNPUBLISH", "PUBLISHED"],
    ["ARCHIVE", "PUBLISHED"],
    ["ARCHIVE", "DRAFT"],
    ["RESTORE_DRAFT", "ARCHIVED"],
  ] as const)
    it(`TC-API-006-006 ${action} on ${from} is 200 with an invalid setting: only PUBLISH judges the origin`, async () => {
      await seed(from);
      await dataOf(await change(action, LOGO_KEY, { sponsorImageOrigins: undefined }));
    });

  for (const [label, state, expectedUpdatedAt] of [
    ["a refused state (ARCHIVED)", "ARCHIVED", undefined],
    ["a stale expected_updated_at on a DRAFT", "DRAFT", "2020-01-01T00:00:00.000Z"],
  ] as const)
    it(`TC-API-006-006 ${label} is 409 STATE_CONFLICT before the PUBLISH re-validation: a stored name the Input rules refuse does not make it 422`, async () => {
      await seed(state);
      await setLogoColumn(admin, TARGET, "display_name", " 合成スポンサー");
      const expected = expectedUpdatedAt ?? (await rowOf()).updatedAt;
      await unchangedBy(async () => {
        await expectRejected(
          await app().publication(TARGET, publicationBody("PUBLISH", expected)),
          409,
          "STATE_CONFLICT",
        );
      });
    });

  it("TC-API-006-006 the order of the judgements: a refused state and a stale expected_updated_at are 409 before the setting is judged, and a stored value the Input rules refuse is 422 before an invalid setting", async () => {
    await seed("ARCHIVED");
    await unchangedBy(async () => {
      await expectRejected(
        await change("PUBLISH", LOGO_KEY, { sponsorImageOrigins: undefined }),
        409,
        "STATE_CONFLICT",
      );
    });
    await dataOf(await change("RESTORE_DRAFT", OTHER_LOGO_KEY));
    await unchangedBy(async () => {
      await expectRejected(
        await app({ sponsorImageOrigins: undefined }).publication(
          TARGET,
          publicationBody("PUBLISH", "2020-01-01T00:00:00.000Z"),
        ),
        409,
        "STATE_CONFLICT",
      );
    });
    await setLogoColumn(admin, TARGET, "display_name", " 合成スポンサー");
    await unchangedBy(async () => {
      await expectRejected(
        await change("PUBLISH", LOGO_KEY, { sponsorImageOrigins: undefined }),
        422,
        "DOMAIN_RULE_VIOLATION",
      );
    });
  });
});

describe("TC-API-006-507 a re-send of API-ADM-CNT-021 within the record's lifetime is a replay; after it expired or was lost the command is judged again and the state and expected_updated_at make it a 409 (TST-IDM-008, API-IDM-007, API-IDM-008, API-IDM-010, DB-IDM-002)", () => {
  const firstPublish = async () => {
    await seed("DRAFT");
    const body = publicationBody("PUBLISH", (await rowOf()).updatedAt);
    const created = await dataOf(await app().publication(TARGET, body));
    return { body, created };
  };
  /** The record of the first PUBLISH: the oldest one of the Operation (a later command under another key has its own). */
  const firstRecordId = async (): Promise<string> =>
    (
      await admin.query(
        "SELECT id::text AS id FROM app.idempotency_records WHERE operation_id = 'API-ADM-CNT-021' ORDER BY id LIMIT 1",
      )
    ).rows[0].id as string;
  const expireRecord = async () => {
    const { rows } = await admin.query(
      `SELECT to_char((transaction_timestamp() - interval '1 hour') AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS past`,
    );
    await setRecordTimes(admin, await firstRecordId(), rows[0].past as string, 0);
  };
  const loseRecord = async () => {
    await admin.query("DELETE FROM app.idempotency_records WHERE id = $1::bigint", [
      await firstRecordId(),
    ]);
  };

  it("TC-API-006-507 (a) within the lifetime: after another key UNPUBLISHed the Logo, the same key and body is 200 with the current detail and judges nothing (also with an invalid origin setting); no Audit Event is added", async () => {
    const { body } = await firstPublish();
    const unpublished = await dataOf(await change("UNPUBLISH", OTHER_LOGO_KEY));
    for (const options of [{}, { sponsorImageOrigins: undefined }])
      await unchangedBy(async () => {
        expect(await dataOf(await app(options).publication(TARGET, body))).toEqual(unpublished);
      });
    expect(await audits()).toHaveLength(2);
  });

  for (const [label, forget] of [
    ["expired", expireRecord],
    ["lost", loseRecord],
  ] as const) {
    it(`TC-API-006-507 (b) a record that is ${label}: the same key and body on the still PUBLISHED Logo is judged as a first request, 409 STATE_CONFLICT by the state, with no row or Audit Event changed`, async () => {
      const { body } = await firstPublish();
      await forget();
      await unchangedBy(async () => {
        await expectRejected(await app().publication(TARGET, body), 409, "STATE_CONFLICT");
      });
      expect(await audits()).toHaveLength(1);
    });

    it(`TC-API-006-507 (b) a record that is ${label}: the same key and body on the Logo another key UNPUBLISHed is 409 STATE_CONFLICT by expected_updated_at, not a replay and not IDEMPOTENCY_KEY_REUSED`, async () => {
      const { body } = await firstPublish();
      await dataOf(await change("UNPUBLISH", OTHER_LOGO_KEY));
      await forget();
      await unchangedBy(async () => {
        await expectRejected(await app().publication(TARGET, body), 409, "STATE_CONFLICT");
      });
      expect((await rowOf()).state).toBe("DRAFT");
      expect(await audits()).toHaveLength(2);
    });
  }
});
