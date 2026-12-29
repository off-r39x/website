// PR-L2-5d-2 C1 (TC-API-006-503, 504, 505 and 506, G3 on a real PostgreSQL 17): the writes of the Sponsor Logo repository
// (createSponsorLogoAdminRepository(pool).create / update, API-ADM-CNT-019 / 020; SPEC-110 §47.1, §41 API-ADM-READ-004;
// SPEC-100 DB-TIM-004; SPEC-160 §36.1, §42, OBS-ALT-035, §59-78) on the app_api_runtime role (verified TLS). The input and
// result names are those of tests/harness/api/sponsor-logo-admin-rig.ts. The faults are on the database side (a REVOKE, a
// trigger in a private schema, a refused connection, values written by the setup identity) or a wrapped pool of the harness that
// resets the connection on the Audit insert; production has no hook. An Audit
// persistence failure is `audit_write_failed` only when the Audit Event insert is what ended the transaction. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before
// `create` and `update` exist: every case fails until PR-L2-5d-2 C3 (the HTTP cases until C4).
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as contract from "@off-r39x/api-contract";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import { createRecordingAuditWriteFailureMetrics } from "../harness/api/audit-write-failure-metrics.ts";
import {
  createBody,
  detailData,
  LOGO_KEY,
  type LogoChangesLike,
  type LogoCreateInputLike,
  type LogoCreateResultLike,
  type LogoImageCheckLike,
  type LogoUpdateInputLike,
  type LogoUpdateResultLike,
  type LogoValuesLike,
  logoDbApp,
  OTHER_LOGO_KEY,
  ref,
  type SponsorLogoRowLike,
} from "../harness/api/sponsor-logo-admin-rig.ts";
import { installStatementFault, type StatementFault } from "../harness/db/event-update-faults.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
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
  auditInsertConnectionLoss,
  hangingConnectPool,
  installLogoWriteDelay,
  LOGO_MUTATION_OPERATIONS,
  logoAuditSharesTransaction,
  seedLogo,
  setLogoColumn,
  storedLogos,
  withoutAuditInsert,
} from "../harness/db/sponsor-logo-admin-fixtures.ts";
import { readUpdatedAtMicros, setUpdatedAtMicros } from "../harness/db/updated-at.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const EVENT_REF = ref(0xe01);
const TARGET = ref(0xa01);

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
  await resetPublicContent(admin);
  await resetRoleWorld(admin);
  actor = await seedMember(admin);
  await giveRole(admin, actor, "ADMINISTRATOR");
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
  eventId = await insertEvent(admin, { ref: EVENT_REF });
  await seedLogo(admin, eventId, { ref: TARGET, sortOrder: 1, state: "DRAFT" });
});

interface WriteRepository {
  create(input: LogoCreateInputLike): Promise<LogoCreateResultLike>;
  update(input: LogoUpdateInputLike): Promise<LogoUpdateResultLike>;
}
const repositoryOn = (pool: Pool): WriteRepository =>
  dbPackage.createSponsorLogoAdminRepository(pool) as unknown as WriteRepository;
const repository = () => repositoryOn(runtime.pool);

/** The check the service builds from the response schema. */
const acceptsDetail = (row: SponsorLogoRowLike): boolean =>
  (
    (contract as unknown as Record<string, z.ZodType>).adminSponsorLogoDetailSchema as z.ZodType
  ).safeParse(detailData(row)).success;

interface InputOptions {
  key?: string;
  accepts?: (row: SponsorLogoRowLike) => boolean;
  check?: LogoImageCheckLike;
}
const common = (operationId: string, body: unknown, params: object, options: InputOptions) => ({
  claim: {
    principalProfileRef: actor.ref,
    operationId,
    keyDigest: keyDigest(options.key ?? LOGO_KEY),
    requestDigest: requestDigest({ params: params as never, query: {}, body: body as never }),
  },
  actorProfileRef: actor.ref,
  audit: { requestId: randomUUID(), operationExecutionId: randomUUID() },
  checkImageOrigin: () => options.check ?? ("ok" as const),
  acceptsDetail: options.accepts ?? acceptsDetail,
});
const VALUES: LogoValuesLike = {
  displayName: "合成スポンサー 新",
  imageUrl: "https://logos.example.com/new.png",
  linkUrl: null,
  sortOrder: 0,
};
const createInput = (options: InputOptions = {}): LogoCreateInputLike => ({
  ...common("API-ADM-CNT-019", VALUES, {}, options),
  values: VALUES,
});
const wireUpdatedAt = async (logoRef = TARGET): Promise<string> => {
  const row = (await storedLogos(admin)).find((logo) => logo.ref === logoRef);
  if (row === undefined) throw new Error("no such Logo");
  return row.updatedAt;
};
const updateInput = (
  changes: LogoChangesLike,
  expected: string,
  options: InputOptions = {},
  logoRef = TARGET,
): LogoUpdateInputLike => ({
  ...common("API-ADM-CNT-020", { ...changes, expected }, { logo_ref: logoRef }, options),
  logoRef,
  changes,
  expectedUpdatedAt: expected,
});
const logoOf = (result: LogoCreateResultLike | LogoUpdateResultLike): SponsorLogoRowLike => {
  if (!("logo" in result)) throw new Error(`no Logo: ${JSON.stringify(result)}`);
  return result.logo;
};
const audits = () => roleAuditRows(admin, LOGO_MUTATION_OPERATIONS);
const unchangedBy = async (work: () => Promise<unknown>): Promise<void> => {
  const before = await fingerprintAllTables(admin);
  await work();
  expect(await fingerprintAllTables(admin)).toEqual(before);
};
const sortOrderChange = 9;
const nameOfTarget = async (): Promise<string> =>
  (await storedLogos(admin)).find((logo) => logo.ref === TARGET)?.displayName ?? "";

describe("TC-API-006-503 updated_at always moves forward, at least one millisecond (DB-TIM-004, SPEC-110 §10)", () => {
  const microsAfterNow = async (): Promise<string> =>
    (
      await admin.query(
        `SELECT to_char((transaction_timestamp() + interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      )
    ).rows[0].at as string;
  const wireOf = (micros: string) => `${micros.slice(0, 23)}Z`;

  it("TC-API-006-503 (a) a stored time an hour ahead: the update succeeds with the millisecond value of it and the new updated_at is exactly 1 ms later; two more updates each give a new value", async () => {
    const ahead = `${(await microsAfterNow()).slice(0, 20)}345678Z`;
    await setUpdatedAtMicros(admin, "app.sponsor_logos", TARGET, ahead);
    let expected = wireOf(ahead);
    const seen = [expected];
    for (const sortOrder of [9, 10, 11]) {
      const result = await repository().update(
        updateInput({ sortOrder }, expected, { key: `synthetic-logo-key-503-${sortOrder}` }),
      );
      expect(result.status).toBe("updated");
      expected = logoOf(result).updatedAt;
      expect(Date.parse(expected) - Date.parse(seen.at(-1) as string)).toBe(1);
      seen.push(expected);
    }
    expect(await readUpdatedAtMicros(admin, "app.sponsor_logos", TARGET)).toBe(
      `${expected.slice(0, 23)}000Z`,
    );
  });

  it("TC-API-006-503 (b) a stored .345678 matches the expected .345 of the same second", async () => {
    await setUpdatedAtMicros(admin, "app.sponsor_logos", TARGET, "2026-11-02T00:00:12.345678Z");
    const result = await repository().update(
      updateInput({ sortOrder: sortOrderChange }, "2026-11-02T00:00:12.345Z"),
    );
    expect(result.status).toBe("updated");
  });
});

describe("TC-API-006-504 the detail is checked before the commit and a refused one leaves nothing (API-ADM-READ-004, SPEC-160 §37, OBS-AUD-007, TST-DB-006, TST-DB-007)", () => {
  const refuses = () => false;

  it("TC-API-006-504 (a) create, update and NOOP with a refused detail are stored_value_invalid and change no table", async () => {
    const expected = await wireUpdatedAt();
    const name = await nameOfTarget();
    await unchangedBy(async () => {
      expect(await repository().create(createInput({ accepts: refuses }))).toEqual({
        status: "stored_value_invalid",
      });
      expect(
        await repository().update(
          updateInput({ sortOrder: sortOrderChange }, expected, { accepts: refuses }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
      expect(
        await repository().update(
          updateInput({ displayName: name }, expected, { accepts: refuses }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
    });
  });

  it("TC-API-006-504 (b) a replay of a create and of an update with a refused detail is stored_value_invalid and changes nothing", async () => {
    expect((await repository().create(createInput())).status).toBe("created");
    const expected = await wireUpdatedAt();
    expect(
      (
        await repository().update(
          updateInput({ sortOrder: sortOrderChange }, expected, { key: OTHER_LOGO_KEY }),
        )
      ).status,
    ).toBe("updated");
    await unchangedBy(async () => {
      expect(await repository().create(createInput({ accepts: refuses }))).toEqual({
        status: "stored_value_invalid",
      });
      expect(
        await repository().update(
          updateInput({ sortOrder: sortOrderChange }, expected, {
            key: OTHER_LOGO_KEY,
            accepts: refuses,
          }),
        ),
      ).toEqual({ status: "stored_value_invalid" });
    });
  });

  it("TC-API-006-504 (c) a refusal (404, 409, 422, 503, no Event, two Events) writes nothing and only a 409 asks for the detail (of the locked row, to tell it from a stored value inconsistency); the Event count and the 409s are judged before the allowed origin", async () => {
    const accepts = vi.fn(() => true);
    // API-ADM-READ-004 1 (PR #200 c628ad8b, the same in PR #202): a 409 first asks whether the locked row is one the response
    // schema accepts, so that an unmatchable stored updated_at is 500 (504 (e)); an accepted row stays a 409.
    const conflictAccepts = vi.fn((_row: SponsorLogoRowLike) => true);
    const expected = await wireUpdatedAt();
    const archived = ref(0xa03);
    await seedLogo(admin, eventId, { ref: archived, sortOrder: 3, state: "ARCHIVED" });
    const archivedExpected = await wireUpdatedAt(archived);
    await unchangedBy(async () => {
      for (const [check, status] of [
        ["origin", "origin"],
        ["misconfigured", "misconfigured"],
      ] as const) {
        expect(await repository().create(createInput({ check, accepts }))).toEqual({ status });
        expect(
          await repository().update(
            updateInput({ imageUrl: VALUES.imageUrl }, expected, { check, accepts }),
          ),
        ).toEqual({ status });
      }
      expect(
        await repository().update(
          updateInput({ sortOrder: 9 }, "2020-01-01T00:00:00.000Z", { accepts: conflictAccepts }),
        ),
      ).toEqual({ status: "conflict" });
      // A refused origin does not hide a 409: a stale expected_updated_at, and an ARCHIVED row with its current one.
      for (const [at, logoRef] of [
        ["2020-01-01T00:00:00.000Z", TARGET],
        [archivedExpected, archived],
      ] as const)
        expect(
          await repository().update(
            updateInput(
              { imageUrl: VALUES.imageUrl },
              at,
              { check: "origin", accepts: conflictAccepts },
              logoRef,
            ),
          ),
        ).toEqual({ status: "conflict" });
      expect(
        await repository().update(updateInput({ sortOrder: 9 }, expected, { accepts }, ref(0xaff))),
      ).toEqual({ status: "not_found" });
    });
    await insertEvent(admin, { ref: ref(0xe02), name: "Synthetic Event B" });
    await unchangedBy(async () => {
      expect(await repository().create(createInput({ accepts }))).toEqual({
        status: "multiple_events",
      });
    });
    await resetPublicContent(admin);
    await unchangedBy(async () => {
      expect(await repository().create(createInput({ accepts }))).toEqual({ status: "no_event" });
      expect(await repository().create(createInput({ check: "origin", accepts }))).toEqual({
        status: "no_event",
      });
    });
    expect(accepts).not.toHaveBeenCalled();
    expect(conflictAccepts).toHaveBeenCalledTimes(3);
    expect(conflictAccepts.mock.calls.map(([row]) => row.logoRef)).toEqual([
      TARGET,
      TARGET,
      archived,
    ]);
  });

  it("TC-API-006-504 (d) the detail the check is given has millisecond times, and the repository has list, detail, create and update and no function that deletes", async () => {
    const seen: SponsorLogoRowLike[] = [];
    await repository().create(
      createInput({
        accepts: (row) => {
          seen.push(structuredClone(row));
          return true;
        },
      }),
    );
    expect(seen).toHaveLength(1);
    for (const value of [seen[0]?.createdAt, seen[0]?.updatedAt])
      expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(seen[0]?.publishedAt).toBeNull();
    expect(Object.keys(dbPackage.createSponsorLogoAdminRepository(runtime.pool)).sort()).toEqual([
      "create",
      "detail",
      "list",
      "update",
    ]);
  });

  for (const state of ["DRAFT", "ARCHIVED"] as const)
    for (const [label, stored] of [
      ["infinity", "infinity"],
      ["-infinity", "-infinity"],
      ["in the year 10000", "10000-01-01 00:00:00+00"],
    ] as const)
      it(`TC-API-006-504 (e) a ${state} row whose updated_at is ${label}, which no expected_updated_at can match, is stored_value_invalid and not conflict, and changes no table (API-ADM-READ-004 1)`, async () => {
        const seeded = await wireUpdatedAt();
        await setLogoColumn(admin, TARGET, "state", state);
        // No CHECK holds the range of a stored time, so the setup identity can write it.
        await admin.query(
          "UPDATE app.sponsor_logos SET updated_at = $2::timestamptz WHERE public_ref = $1::uuid",
          [TARGET, stored],
        );
        await unchangedBy(async () => {
          for (const [index, expected] of [
            seeded,
            "9999-12-31T23:59:59.999Z",
            "0000-01-01T00:00:00.000Z",
          ].entries())
            expect(
              await repository().update(
                updateInput({ sortOrder: sortOrderChange }, expected, {
                  key: `synthetic-logo-key-504-e${index}`,
                }),
              ),
              expected,
            ).toEqual({ status: "stored_value_invalid" });
        });
      });
});

async function withFault(fault: StatementFault, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await fault.remove();
  }
}
/** The three writes that record an Audit Event: a create, an update and a NOOP. */
const writes = async (on: () => WriteRepository = repository) => {
  const expected = await wireUpdatedAt();
  const name = await nameOfTarget();
  return [
    ["create", "created", () => on().create(createInput())],
    ["update", "updated", () => on().update(updateInput({ sortOrder: sortOrderChange }, expected))],
    ["NOOP", "unchanged", () => on().update(updateInput({ displayName: name }, expected))],
  ] as const;
};

describe("TC-API-006-505 an Audit Event that cannot be written rolls the change back and is audit_write_failed; only the failure that ended the transaction counts (TST-DB-008, TST-OBS-003, OBS-AUD-007, SPEC-160 §36.1, FP.AUDIT.INSERT_FAILURE)", () => {
  for (const index of [0, 1, 2] as const) {
    const label = ["create", "update", "NOOP"][index];
    it(`TC-API-006-505 (a) ${label}: revoked, it is audit_write_failed (unexpected) with nothing written, and succeeds with the same key afterwards`, async () => {
      const [, status, run] = (await writes())[index];
      await unchangedBy(async () => {
        await withoutAuditInsert(admin, async () => {
          expect(await run()).toEqual({ status: "audit_write_failed", failure: "unexpected" });
        });
      });
      expect((await run()).status).toBe(status);
      expect(await audits()).toHaveLength(1);
    });

    // 40001 is retried until the retries are spent. 53300 is not retried and, being a SQLSTATE, ends the transaction as the
    // driver's own error (transaction() does not wrap it).
    for (const sqlstate of ["40001", "53300"])
      it(`TC-API-006-505 (b) ${label}: an Audit insert that fails with ${sqlstate} on every attempt is audit_write_failed (temporary) with nothing written`, async () => {
        const [, , run] = (await writes())[index];
        const fault = await installStatementFault(
          admin,
          "app.audit_events",
          "BEFORE INSERT",
          sqlstate,
          "always",
        );
        await withFault(fault, () =>
          unchangedBy(async () => {
            expect(await run()).toEqual({ status: "audit_write_failed", failure: "temporary" });
            expect(await fault.raised()).toBeGreaterThanOrEqual(1);
          }),
        );
      });

    // An errno has no SQLSTATE, so transaction() wraps it: the Audit insert is then the `cause` of what the repository catches.
    it(`TC-API-006-505 (b) ${label}: an Audit insert that loses the connection (ECONNRESET, a DatabaseUnavailableError caused by it) is audit_write_failed (temporary) with nothing written`, async () => {
      const loss = auditInsertConnectionLoss(runtime.pool);
      const [, , run] = (await writes(() => repositoryOn(loss.pool)))[index];
      await unchangedBy(async () => {
        expect(await run()).toEqual({ status: "audit_write_failed", failure: "temporary" });
      });
      expect(loss.raised()).toBe(1);
    });
  }

  it("TC-API-006-505 (c) an Audit insert that fails with 40001 once and succeeds on the retry is a success with one Audit Event and one record, not an Audit persistence failure", async () => {
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(fault, async () => {
      expect((await repository().create(createInput())).status).toBe("created");
      expect(await fault.raised()).toBe(1);
    });
    expect(await audits()).toHaveLength(1);
    expect(await roleRecords(admin, "API-ADM-CNT-019")).toHaveLength(1);
  });

  it("TC-API-006-505 (d) when the retry after a failed Audit insert fails before its callback (the connection), the answer is unavailable, not audit_write_failed", async () => {
    let connects = 0;
    const flakyPool = {
      connect: async () => {
        connects += 1;
        if (connects === 2)
          throw Object.assign(new Error("synthetic connection refused"), { code: "ECONNREFUSED" });
        return runtime.pool.connect();
      },
    } as unknown as Pool;
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(fault, () =>
      unchangedBy(async () => {
        expect(await repositoryOn(flakyPool).create(createInput())).toEqual({
          status: "unavailable",
        });
        expect(await fault.raised()).toBe(1);
      }),
    );
    expect(connects).toBe(2);
  });

  it("TC-API-006-505 (e) a failure of the business change or of the record is not audit_write_failed: a temporary one is unavailable and another is thrown", async () => {
    const expected = await wireUpdatedAt();
    for (const [table, timing, run] of [
      ["app.sponsor_logos", "BEFORE INSERT", () => repository().create(createInput())],
      [
        "app.sponsor_logos",
        "BEFORE UPDATE",
        () => repository().update(updateInput({ sortOrder: 9 }, expected)),
      ],
      ["app.idempotency_records", "BEFORE UPDATE", () => repository().create(createInput())],
    ] as const) {
      const thrown = await installStatementFault(admin, table, timing, "P0001", "always");
      await withFault(thrown, () =>
        unchangedBy(async () => {
          await expect(run()).rejects.toMatchObject({ code: "P0001" });
        }),
      );
      const temporary = await installStatementFault(admin, table, timing, "40001", "always");
      await withFault(temporary, () =>
        unchangedBy(async () => {
          expect(await run()).toEqual({ status: "unavailable" });
        }),
      );
    }
  });

  const overHttp = (pool: Pool = runtime.pool) => {
    const metrics = createRecordingAuditWriteFailureMetrics();
    const app = logoDbApp({
      sponsorLogos: dbPackage.createSponsorLogoAdminRepository(pool),
      capabilityDenials: dbPackage.createCapabilityDenialRepository(runtime.pool),
      actor,
      auditWriteFailures: metrics,
    });
    const logged = () =>
      app.records.filter((record) => record.event_name === "observability.audit.write_failed");
    return { app, metrics, logged };
  };
  const httpWrites = async () => {
    const expected = await wireUpdatedAt();
    const name = await nameOfTarget();
    return [
      ["API-ADM-CNT-019", 201, (app: ReturnType<typeof logoDbApp>) => app.create(createBody())],
      [
        "API-ADM-CNT-020",
        200,
        (app: ReturnType<typeof logoDbApp>) =>
          app.patch(TARGET, { sort_order: 9, expected_updated_at: expected }),
      ],
      [
        "API-ADM-CNT-020",
        200,
        (app: ReturnType<typeof logoDbApp>) =>
          app.patch(TARGET, { display_name: name, expected_updated_at: expected }),
      ],
    ] as const;
  };

  for (const index of [0, 1, 2] as const) {
    const label = ["create", "update", "NOOP"][index];
    for (const [fault, http, code, failureClass, reason] of [
      ["revoked", 500, "INTERNAL_ERROR", null, "unexpected_error"],
      ["53300", 503, "DATABASE_TEMPORARY_FAILURE", "TEMPORARY_FAILURE", "temporary_failure"],
      ["ECONNRESET", 503, "DATABASE_TEMPORARY_FAILURE", "TEMPORARY_FAILURE", "temporary_failure"],
    ] as const)
      it(`TC-API-006-505 (f) HTTP ${label}: the Audit insert ${fault} is ${http} ${code}, logs observability.audit.write_failed once, counts r39x_audit_write_failures_total once and writes nothing (SPEC-160 §42, OBS-ALT-035)`, async () => {
        const [operationId, , send] = (await httpWrites())[index];
        const loss = fault === "ECONNRESET" ? auditInsertConnectionLoss(runtime.pool) : undefined;
        const { app, metrics, logged } = overHttp(loss?.pool);
        const check = async () => {
          const res = await send(app);
          expect(res.status).toBe(http);
          expect((await res.json()).error).toMatchObject({ code, details: null });
          expect(logged()).toHaveLength(1);
          expect(logged()[0]).toMatchObject({
            level: "ERROR",
            result: "FAILED",
            operation_id: operationId,
            request_id: res.headers.get("X-Request-Id"),
            failure_class: failureClass,
            ...(failureClass === null ? { error_code: "UNEXPECTED_INTERNAL_ERROR" } : {}),
          });
          expect(metrics.calls).toEqual([{ operation: operationId, reason }]);
        };
        await unchangedBy(async () => {
          if (fault === "revoked") await withoutAuditInsert(admin, check);
          else if (loss !== undefined) {
            await check();
            expect(loss.raised()).toBe(1);
          } else {
            const injected = await installStatementFault(
              admin,
              "app.audit_events",
              "BEFORE INSERT",
              fault,
              "always",
            );
            await withFault(injected, check);
          }
        });
      });
  }

  it("TC-API-006-505 (g) HTTP: a retry that succeeds, and a failure of the business change, count nothing and log no Audit persistence failure", async () => {
    const once = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(once, async () => {
      const { app, metrics, logged } = overHttp();
      expect((await app.create(createBody())).status).toBe(201);
      expect(await once.raised()).toBe(1);
      expect(logged()).toEqual([]);
      expect(metrics.calls).toEqual([]);
    });
    const business = await installStatementFault(
      admin,
      "app.sponsor_logos",
      "BEFORE INSERT",
      "P0001",
      "always",
    );
    await withFault(business, async () => {
      const { app, metrics, logged } = overHttp();
      expect((await app.create(createBody(), OTHER_LOGO_KEY)).status).toBe(500);
      expect(logged()).toEqual([]);
      expect(metrics.calls).toEqual([]);
    });
  });

  /** The HTTP write, keeping what the repository answered: a 503 alone does not tell audit_write_failed from unavailable. */
  const recordedOverHttp = (pool: Pool = runtime.pool) => {
    const real = dbPackage.createSponsorLogoAdminRepository(pool);
    const results: unknown[] = [];
    const keep = <Result>(result: Result): Result => {
      results.push(result);
      return result;
    };
    const metrics = createRecordingAuditWriteFailureMetrics();
    const app = logoDbApp({
      sponsorLogos: {
        list: real.list,
        detail: real.detail,
        create: async (input: Parameters<typeof real.create>[0]) => keep(await real.create(input)),
        update: async (input: Parameters<typeof real.update>[0]) => keep(await real.update(input)),
      },
      capabilityDenials: dbPackage.createCapabilityDenialRepository(runtime.pool),
      actor,
      auditWriteFailures: metrics,
    });
    const logged = () =>
      app.records.filter((record) => record.event_name === "observability.audit.write_failed");
    return { app, results, metrics, logged };
  };
  const expectTemporary = async (res: Response) => {
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      details: null,
    });
  };
  type Delayed = Parameters<typeof installLogoWriteDelay>;
  /** Each delay is 4.5 s, so the 8 s transaction deadline falls inside the second one the transaction reaches. */
  const withDelays = async (
    targets: readonly (readonly [Delayed[1], NonNullable<Delayed[2]>])[],
    work: () => Promise<void>,
  ) => {
    const delays: { remove(): Promise<void> }[] = [];
    try {
      for (const [table, timing] of targets)
        delays.push(await installLogoWriteDelay(admin, table, timing));
      await work();
    } finally {
      for (const delay of delays.reverse()) await delay.remove();
    }
  };
  const claimDelay = ["app.idempotency_records", "BEFORE INSERT"] as const;
  /** A transaction that ended before or after its Audit insert: unavailable, and no Audit persistence failure is recorded. */
  const expectUncounted = async (
    send: (app: ReturnType<typeof logoDbApp>) => Promise<Response>,
    pool?: Pool,
  ) => {
    const { app, results, metrics, logged } = recordedOverHttp(pool);
    await expectTemporary(await send(app));
    expect(results).toEqual([{ status: "unavailable" }]);
    expect(logged()).toEqual([]);
    expect(metrics.calls).toEqual([]);
  };

  for (const index of [0, 1, 2] as const) {
    const label = ["create", "update", "NOOP"][index];
    it(`TC-API-006-505 (h) ${label}: the transaction deadline reached while the Audit insert runs is audit_write_failed (temporary) and 503, logs observability.audit.write_failed and counts it once each, and writes nothing (SPEC-160 §42, OBS-ALT-035, FP.DB.INSIDE_STATEMENT)`, async () => {
      const [operationId, , send] = (await httpWrites())[index];
      const { app, results, metrics, logged } = recordedOverHttp();
      await unchangedBy(() =>
        withDelays([claimDelay, ["app.audit_events", "BEFORE INSERT"]], async () => {
          const res = await send(app);
          await expectTemporary(res);
          expect(results).toEqual([{ status: "audit_write_failed", failure: "temporary" }]);
          expect(logged()).toHaveLength(1);
          expect(logged()[0]).toMatchObject({
            level: "ERROR",
            result: "FAILED",
            operation_id: operationId,
            request_id: res.headers.get("X-Request-Id"),
            failure_class: "TEMPORARY_FAILURE",
          });
          expect(metrics.calls).toEqual([{ operation: operationId, reason: "temporary_failure" }]);
        }),
      );
    });

    it(`TC-API-006-505 (i) ${label}: the transaction deadline reached after the Audit insert succeeded (in the record's UPDATE) is unavailable, not audit_write_failed, and neither logged nor counted`, async () => {
      const [, , send] = (await httpWrites())[index];
      await unchangedBy(() =>
        withDelays([claimDelay, ["app.idempotency_records", "BEFORE UPDATE"]], () =>
          expectUncounted(send),
        ),
      );
    });

    it(`TC-API-006-505 (i) ${label}: when the Audit insert fails with 40001 and the retry reaches the deadline before its own insert (a connection that never comes), it is unavailable, not audit_write_failed, and neither logged nor counted`, async () => {
      const [, , send] = (await httpWrites())[index];
      const hanging = hangingConnectPool(runtime.pool, 2);
      const fault = await installStatementFault(
        admin,
        "app.audit_events",
        "BEFORE INSERT",
        "40001",
        "once",
      );
      await withFault(fault, () =>
        unchangedBy(async () => {
          await expectUncounted(send, hanging.pool);
          expect(await fault.raised()).toBe(1);
        }),
      );
      expect(hanging.connects()).toBe(2);
    });
  }

  for (const [index, label, timing] of [
    [0, "create", "BEFORE INSERT"],
    [1, "update", "BEFORE UPDATE"],
  ] as const)
    it(`TC-API-006-505 (i) ${label}: the transaction deadline reached before the Audit insert starts (in the Sponsor Logo ${timing.slice(7)}) is unavailable, not audit_write_failed, and neither logged nor counted`, async () => {
      const [, , send] = (await httpWrites())[index];
      await unchangedBy(() =>
        withDelays([claimDelay, ["app.sponsor_logos", timing]], () => expectUncounted(send)),
      );
    });
});

describe("TC-API-006-506 the Audit Event is written in the transaction of the change, or of the record of a NOOP (TST-DB-007, OBS-AUD-007)", () => {
  it("TC-API-006-506 a create and an update carry the transaction timestamp of the row's created_at / updated_at", async () => {
    const created = logoOf(await repository().create(createInput()));
    expect(
      await logoAuditSharesTransaction(admin, created.logoRef, "created_at", "API-ADM-CNT-019"),
    ).toBe(true);
    await repository().update(
      updateInput({ sortOrder: sortOrderChange }, await wireUpdatedAt(), { key: OTHER_LOGO_KEY }),
    );
    expect(await logoAuditSharesTransaction(admin, TARGET, "updated_at", "API-ADM-CNT-020")).toBe(
      true,
    );
  });

  it("TC-API-006-506 a NOOP Audit Event carries the transaction timestamp of its replay record", async () => {
    await repository().update(
      updateInput({ displayName: await nameOfTarget() }, await wireUpdatedAt()),
    );
    const { rows } = await admin.query(
      `SELECT (a.occurred_at = r.created_at) AS same FROM app.audit_events a, app.idempotency_records r
        WHERE a.operation_id = 'API-ADM-CNT-020' AND r.operation_id = 'API-ADM-CNT-020'`,
    );
    expect(rows).toEqual([{ same: true }]);
  });
});
