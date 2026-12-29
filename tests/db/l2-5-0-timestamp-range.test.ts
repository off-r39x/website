import { readFile } from "node:fs/promises";
import { Client, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { timestampMicrosecondSql, timestampWireSql } from "../../packages/db/src/updated-at.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { OUT_OF_RANGE_INSTANTS } from "../harness/db/timestamp-range.ts";

// Issue #184 (TC-DB-TIM-004-005, G3 on a real PostgreSQL 17): the timestamp fragments run by app_api_runtime over verified TLS.
// (1) The microsecond fragment keeps NULL, shows the edges of the years 0001-9999 and renders every other instant as
// 'out-of-range'. (2) Inside that range the output of both fragments is byte for byte the output of the to_char expression the
// repositories wrote by hand before this Issue (MS and US), so no client sees another value. Both under UTC, Asia/Tokyo (an
// instant before 1900 has a local mean time offset there) and America/Los_Angeles. Needs TEST_DATABASE_URL and TEST_DATABASE_CA;
// fails (does not skip) without them. Synthetic data only.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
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

const ZONES = ["UTC", "Asia/Tokyo", "America/Los_Angeles"];

async function inEveryZone(work: (client: PoolClient, zone: string) => Promise<void>) {
  const client = await runtime.pool.connect();
  try {
    await client.query("BEGIN");
    for (const zone of ZONES) {
      await client.query(`SET LOCAL TimeZone = '${zone}'`);
      await work(client, zone);
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const literal = (value: string | null) =>
  value === null ? "NULL::timestamptz" : `'${value}'::timestamptz`;

/** The expressions the repositories held before Issue #184, fixed here as text. */
const OLD_MS = `to_char(v AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const OLD_US = `to_char(v AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

describe("TC-DB-TIM-004-005 the fragments on a real PostgreSQL 17 (DB-TIM-004, API-QRY-005, SPEC-110 §10)", () => {
  it("TC-DB-TIM-004-005 (a) the microsecond fragment: the edges of the calendar with six digits, 'out-of-range' outside it, NULL for NULL, whatever the session TimeZone", async () => {
    const cases: [string | null, string | null][] = [
      ["0001-01-01 00:00:00+00", "0001-01-01T00:00:00.000000Z"],
      ["9999-12-31 23:59:59.999999+00", "9999-12-31T23:59:59.999999Z"],
      ...OUT_OF_RANGE_INSTANTS.map((value): [string, string] => [value, "out-of-range"]),
      [null, null],
    ];
    await inEveryZone(async (client, zone) => {
      for (const [value, expected] of cases) {
        const result = await client.query(
          `SELECT ${timestampMicrosecondSql("v")} AS sort FROM (VALUES (${literal(value)})) t(v)`,
        );
        expect(result.rows[0].sort, `${zone} ${String(value)}`).toBe(expected);
      }
    });
  });

  it("TC-DB-TIM-004-005 (b) inside the range both fragments give the very bytes of the hand-written to_char (MS and US), also for a local mean time instant and the last microsecond of 9999", async () => {
    const instants = [
      "2030-06-15 00:00:12.123456+00",
      "2030-06-15 00:00:12.999999+00",
      "2030-06-15 00:00:12.000500+00",
      "1970-01-01 00:00:00+00",
      "1880-01-01 00:00:00.123456+00",
      "0001-01-01 00:00:00+00",
      "9999-12-31 23:59:59.999999+00",
      "9999-12-31 23:59:59.9995+00",
    ];
    await inEveryZone(async (client, zone) => {
      for (const value of instants) {
        const result = await client.query(
          `SELECT ${OLD_MS} AS old_ms, ${timestampWireSql("v")} AS new_ms,
                  ${OLD_US} AS old_us, ${timestampMicrosecondSql("v")} AS new_us
             FROM (VALUES (${literal(value)})) t(v)`,
        );
        const row = result.rows[0] as Record<string, string>;
        expect(row.new_ms, `${zone} ${value} MS`).toBe(row.old_ms);
        expect(row.new_us, `${zone} ${value} US`).toBe(row.old_us);
      }
    });
  });
});
