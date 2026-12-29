// PR-L2-5d-2 C1 (TC-API-006-502, G10 concurrency, the update part; real PostgreSQL 17): overlapping writes of one Sponsor Logo
// (SPEC-110 §47.1 "Ordering", API-IDM-009, DB-TIM-004; SPEC-170 TST-CON-001 to 003). The race window is made by a lock the setup
// identity holds on the row, not by sleeps: the test waits until PostgreSQL itself reports the writers waiting on a lock, by pid
// and without any statement text. The publication part (API-ADM-CNT-021) is added by PR-L2-5d-3. Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before `update` exists: every case
// fails until PR-L2-5d-2 C3.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  LOGO_KEY,
  type LogoUpdateInputLike,
  type LogoUpdateResultLike,
  OTHER_LOGO_KEY,
  ref,
} from "../harness/api/sponsor-logo-admin-rig.ts";
import { runtimePool, settle, warmPool } from "../harness/db/entry-purchase-fixtures.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { deadlockCount, untilBlockedAny } from "../harness/db/order-release-fixtures.ts";
import { seedOwner } from "../harness/db/owner-order-fixtures.ts";
import { insertEvent, resetPublicContent } from "../harness/db/public-content-rows.ts";
import { roleAuditRows, roleRecords } from "../harness/db/role-assignment-fixtures.ts";
import { seedLogo, storedLogos } from "../harness/db/sponsor-logo-admin-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const TARGET = ref(0xa01);

let admin: Client;
let pool: Pool;
let actor: { ref: string };

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath as string, "utf8");
  // A longer lock_timeout than production's, so that the writers outlive the time it takes to see them wait.
  pool = runtimePool(url as string, ca, 4, { lockMs: 5000 });
  await warmPool(pool, 4);
  actor = await seedOwner(admin);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});
beforeEach(async () => {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
  const eventId = await insertEvent(admin, { ref: ref(0xe01) });
  await seedLogo(admin, eventId, { ref: TARGET, sortOrder: 1, state: "DRAFT" });
});

const update = (input: LogoUpdateInputLike): Promise<LogoUpdateResultLike> =>
  (
    dbPackage.createSponsorLogoAdminRepository(pool) as unknown as {
      update(value: LogoUpdateInputLike): Promise<LogoUpdateResultLike>;
    }
  ).update(input);

const input = (sortOrder: number, key: string, expected: string): LogoUpdateInputLike => ({
  claim: {
    principalProfileRef: actor.ref,
    operationId: "API-ADM-CNT-020",
    keyDigest: keyDigest(key),
    requestDigest: requestDigest({
      params: { logo_ref: TARGET },
      query: {},
      body: { sort_order: sortOrder, expected_updated_at: expected },
    }),
  },
  actorProfileRef: actor.ref,
  audit: { requestId: randomUUID(), operationExecutionId: randomUUID() },
  logoRef: TARGET,
  changes: { sortOrder },
  expectedUpdatedAt: expected,
  checkImageOrigin: () => "ok",
  acceptsDetail: () => true,
});

/**
 * Holds the Logo row with `FOR UPDATE` on a separate connection, starts `first` and `second`, waits until PostgreSQL reports
 * both waiting on a lock, then commits and returns both results. A thrown writer is a failure.
 */
async function overlapped(
  first: LogoUpdateInputLike,
  second: LogoUpdateInputLike,
): Promise<[LogoUpdateResultLike, LogoUpdateResultLike]> {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.sponsor_logos WHERE public_ref = $1::uuid FOR UPDATE", [
      TARGET,
    ]);
    const one = settle(update(first));
    await untilBlockedAny(admin, 1);
    const two = settle(update(second));
    await untilBlockedAny(admin, 2);
    await holder.query("COMMIT");
    const results = [await one, await two].map((settled) => {
      if (settled.settled === "error") throw new Error(settled.message);
      return settled.value;
    });
    return results as [LogoUpdateResultLike, LogoUpdateResultLike];
  } finally {
    await holder.end();
  }
}

const stored = async () => {
  const [row] = await storedLogos(admin);
  if (row === undefined) throw new Error("no Logo");
  return row;
};
const audits = () => roleAuditRows(admin, ["API-ADM-CNT-020"]);

describe("TC-API-006-502 overlapping updates of one Logo are serialised by its row lock (API-ADM-CNT-020, SPEC-110 §47.1, DB-TIM-004, API-IDM-009, TST-CON-001, TST-CON-002, TST-CON-003)", () => {
  it("TC-API-006-502 (a) two keys with the same expected_updated_at: one updates and the other is a conflict, with one COMMITTED Audit Event, one record and one new updated_at", async () => {
    const before = await stored();
    const deadlocks = await deadlockCount(admin);
    const results = await overlapped(
      input(8, LOGO_KEY, before.updatedAt),
      input(9, OTHER_LOGO_KEY, before.updatedAt),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["conflict", "updated"]);
    const winner = results.find((result) => result.status === "updated") as {
      logo: { sortOrder: number; updatedAt: string };
    };
    const after = await stored();
    expect(after.sortOrder).toBe(winner.logo.sortOrder);
    expect(after.updatedAt).toBe(winner.logo.updatedAt);
    expect(after.updatedAt > before.updatedAt).toBe(true);
    expect((await audits()).map((row) => row.audit_result)).toEqual(["COMMITTED"]);
    expect(await roleRecords(admin, "API-ADM-CNT-020")).toHaveLength(1);
    expect(await deadlockCount(admin)).toBe(deadlocks);
  });

  it("TC-API-006-502 (b) the same key and body: the second waits for the first and is its replay (API-IDM-009)", async () => {
    const before = await stored();
    const [one, two] = await overlapped(
      input(8, LOGO_KEY, before.updatedAt),
      input(8, LOGO_KEY, before.updatedAt),
    );
    expect(one.status).toBe("updated");
    expect(two).toEqual({ status: "replay", logo: (one as { logo: unknown }).logo });
    expect(await audits()).toHaveLength(1);
    expect(await roleRecords(admin, "API-ADM-CNT-020")).toHaveLength(1);
  });
});
