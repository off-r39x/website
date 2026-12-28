import { readFile } from "node:fs/promises";
import { Client, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  expectedUpdatedAtParameter,
  timestampWireSql,
  updatedAtWireSql,
} from "../../packages/db/src/updated-at.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  insertAnnouncement,
  insertEvent,
  insertFaq,
  insertLogo,
  resetPublicContent,
} from "../harness/db/public-content-rows.ts";
import {
  MICROS_UTC,
  readUpdatedAtMicros,
  setUpdatedAtMicros,
  type UpdatedAtTable,
} from "../harness/db/updated-at.ts";

// PR-L2-5-0 C1 (TC-DB-TIM-004-002, G3 on a real PostgreSQL 17): the DB-TIM-004 fragments (SPEC-100, UCR-100-007) run by the runtime role
// app_api_runtime (verified TLS) against rows whose `updated_at` has microseconds (SPEC-110 §10, §46.1 の 3 and の 5):
//   (a) `expected_updated_at` is compared with the column truncated to the millisecond: a row at ...12.123999 matches ...12.123 and
//       neither ...12.124 nor ...12.122; a NULL expectation compares as NULL (an Event may omit it, a resource decides what that means);
//   (b) the wire value truncates, it does not round (...12.999999 is ...12.999, never ...13.000);
//   (c) an UPDATE that sets updated_at with the advance fragment moves the millisecond-truncated form forward every time, also twice
//       in the same transaction and also for a row at a future instant, so the value the client holds is never still a match; a row
//       in the past is set to transaction_timestamp();
//   (d) a statement that does not UPDATE (the NOOP of a command or a PATCH) leaves updated_at unchanged to the microsecond.
// Every statement runs inside a transaction that is rolled back, on rows the setup identity inserts and positions. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before
// packages/db/src/updated-at.ts exists, so each case fails until PR-L2-5-0 C3.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const EVENT_REF = "00000000-0000-4000-8000-0000000005e1";
const FAQ_REF = "00000000-0000-4000-8000-0000000005f1";
const ANNOUNCEMENT_REF = "00000000-0000-4000-8000-0000000005a1";
const LOGO_REF = "00000000-0000-4000-8000-0000000005b1";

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
beforeEach(async () => {
  await resetPublicContent(admin);
  const eventId = await insertEvent(admin, { ref: EVENT_REF });
  await insertFaq(admin, eventId, { ref: FAQ_REF, state: "PUBLISHED", sortOrder: 1 });
});

/** Runs `work` as app_api_runtime in a transaction that is always rolled back. */
async function inRolledBackTransaction(work: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await runtime.pool.connect();
  try {
    await client.query("BEGIN");
    const who = await client.query("SELECT current_user AS name");
    expect((who.rows[0] as { name: string }).name).toBe("app_api_runtime");
    await work(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** The lock-and-judge statement of a resource: the wire value and the comparison with `$2` in one SELECT ... FOR UPDATE. */
const JUDGE = `SELECT ${updatedAtWireSql("f.updated_at")} AS wire, ${expectedUpdatedAtMatchSql("f.updated_at", 2)} AS matches
                 FROM app.faq_items f WHERE f.public_ref = $1 FOR UPDATE OF f`;
/** The write of a resource: a real change of a column and `updated_at` moved forward by the DB-TIM-004 expression. */
const ADVANCE = `UPDATE app.faq_items AS f SET answer = f.answer, updated_at = ${advanceUpdatedAtSql()}
                  WHERE f.public_ref = $1
              RETURNING ${updatedAtWireSql("f.updated_at")} AS wire, f.updated_at = transaction_timestamp() AS is_transaction_time`;

async function judge(client: PoolClient, expected: string | null) {
  const result = await client.query(JUDGE, [FAQ_REF, expected]);
  expect(result.rows).toHaveLength(1);
  return result.rows[0] as { wire: string; matches: boolean | null };
}
async function advance(client: PoolClient) {
  const result = await client.query(ADVANCE, [FAQ_REF]);
  expect(result.rowCount).toBe(1);
  return result.rows[0] as { wire: string; is_transaction_time: boolean };
}

describe("TC-DB-TIM-004-002 the fragments of DB-TIM-004 on a real PostgreSQL 17: the match is on the millisecond-truncated value, the wire value truncates, and an UPDATE always moves the truncated value forward (SPEC-100 DB-TIM-004, SPEC-110 §10, §46.1 の 3 / 5)", () => {
  it("TC-DB-TIM-004-002 (a) a row at ...12.123999 matches the expectation ...12.123 and neither ...12.124 nor ...12.122; a NULL expectation is NULL, not false", async () => {
    await setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123999Z");
    await inRolledBackTransaction(async (client) => {
      expect((await judge(client, "2099-05-01T00:00:12.123Z")).matches).toBe(true);
      expect((await judge(client, "2099-05-01T00:00:12.124Z")).matches).toBe(false);
      expect((await judge(client, "2099-05-01T00:00:12.122Z")).matches).toBe(false);
      expect((await judge(client, "2099-05-01T00:00:13.123Z")).matches).toBe(false);
      expect((await judge(client, null)).matches).toBeNull();
    });
  });

  it("TC-DB-TIM-004-002 (a-2) a row on an exact millisecond and a row at its first microsecond match the same expectation; one microsecond before the next millisecond still belongs to the earlier one", async () => {
    await inRolledBackTransaction(async (client) => {
      for (const [at, wire] of [
        ["2099-05-01T00:00:12.123000Z", "2099-05-01T00:00:12.123Z"],
        ["2099-05-01T00:00:12.123001Z", "2099-05-01T00:00:12.123Z"],
        ["2099-05-01T00:00:12.123999Z", "2099-05-01T00:00:12.123Z"],
        ["2099-05-01T00:00:12.124000Z", "2099-05-01T00:00:12.124Z"],
      ] as const) {
        await setUpdatedAtMicros(client, "app.faq_items", FAQ_REF, at);
        const judged = await judge(client, wire);
        expect(judged.matches, at).toBe(true);
        expect(judged.wire, at).toBe(wire);
      }
    });
  });

  it("TC-DB-TIM-004-002 (b) the wire value is the millisecond truncation of the column, never a rounding: ...12.123999 is ...12.123Z and ...12.999999 is ...12.999Z, not the next second", async () => {
    await inRolledBackTransaction(async (client) => {
      await setUpdatedAtMicros(client, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123999Z");
      expect((await judge(client, null)).wire).toBe("2099-05-01T00:00:12.123Z");
      await setUpdatedAtMicros(client, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.999999Z");
      const judged = await judge(client, "2099-05-01T00:00:12.999Z");
      expect(judged.wire).toBe("2099-05-01T00:00:12.999Z");
      expect(judged.matches).toBe(true);
      expect((await judge(client, "2099-05-01T00:00:13.000Z")).matches).toBe(false);
    });
  });

  it("TC-DB-TIM-004-002 (c) an UPDATE of a row at the future instant ...12.123999 sets ...12.124000, and a second UPDATE in the same transaction ...12.125000: the wire value changes every time and the value the client held before is no longer a match", async () => {
    await setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123999Z");
    await inRolledBackTransaction(async (client) => {
      const held = (await judge(client, null)).wire;
      expect(held).toBe("2099-05-01T00:00:12.123Z");

      const first = await advance(client);
      expect(await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF)).toBe(
        "2099-05-01T00:00:12.124000Z",
      );
      expect(first.wire).toBe("2099-05-01T00:00:12.124Z");
      expect(first.wire).not.toBe(held);
      expect((await judge(client, held)).matches).toBe(false);
      expect((await judge(client, first.wire)).matches).toBe(true);

      const second = await advance(client);
      expect(await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF)).toBe(
        "2099-05-01T00:00:12.125000Z",
      );
      expect(second.wire).toBe("2099-05-01T00:00:12.125Z");
      expect((await judge(client, first.wire)).matches).toBe(false);
      expect((await judge(client, second.wire)).matches).toBe(true);
    });
  });

  it("TC-DB-TIM-004-002 (c-2) from a row on an exact millisecond (...12.123000) and from one in the middle (...12.123500) the new value is ...12.124000: past the truncated value even when the microsecond part was zero", async () => {
    await inRolledBackTransaction(async (client) => {
      for (const at of ["2099-05-01T00:00:12.123000Z", "2099-05-01T00:00:12.123500Z"]) {
        await setUpdatedAtMicros(client, "app.faq_items", FAQ_REF, at);
        await advance(client);
        expect(await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF), at).toBe(
          "2099-05-01T00:00:12.124000Z",
        );
      }
    });
  });

  it("TC-DB-TIM-004-002 (c-3) a row in the past is set to transaction_timestamp(); a second UPDATE in the same transaction still moves the wire value forward (to the next millisecond), so two changes inside one millisecond are told apart", async () => {
    await setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2020-01-01T00:00:00.000500Z");
    await inRolledBackTransaction(async (client) => {
      const before = await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF);
      const first = await advance(client);
      expect(first.is_transaction_time).toBe(true);
      const firstMicros = await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF);
      expect(firstMicros).toMatch(MICROS_UTC);
      expect(firstMicros > before).toBe(true);

      const second = await advance(client);
      const secondMicros = await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF);
      expect(secondMicros > firstMicros).toBe(true);
      expect(second.wire).not.toBe(first.wire);
      expect(second.wire > first.wire).toBe(true);
      expect((await judge(client, first.wire)).matches).toBe(false);
    });
  });

  it("TC-DB-TIM-004-002 (d) a statement that does not UPDATE (the lock-and-judge SELECT of a NOOP, with a matching and with a stale expectation) leaves updated_at unchanged to the microsecond", async () => {
    await setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123999Z");
    const before = await readUpdatedAtMicros(admin, "app.faq_items", FAQ_REF);
    expect(before).toBe("2099-05-01T00:00:12.123999Z");
    await inRolledBackTransaction(async (client) => {
      await judge(client, "2099-05-01T00:00:12.123Z");
      await judge(client, "2099-05-01T00:00:12.100Z");
      expect(await readUpdatedAtMicros(client, "app.faq_items", FAQ_REF)).toBe(before);
    });
    expect(await readUpdatedAtMicros(admin, "app.faq_items", FAQ_REF)).toBe(before);
  });

  it("TC-DB-TIM-004-002 (e) the harness sets and reads updated_at to the microsecond on each table of the administration (events, faq_items, announcements, sponsor_logos), so a NOOP case of a resource can compare it exactly", async () => {
    const eventId = (
      await admin.query("SELECT id::text AS id FROM app.events WHERE public_ref = $1", [EVENT_REF])
    ).rows[0].id as string;
    await insertAnnouncement(admin, eventId, {
      ref: ANNOUNCEMENT_REF,
      state: "PUBLISHED",
      publishedAt: "2030-05-01T00:00:00.000Z",
    });
    await insertLogo(admin, eventId, { ref: LOGO_REF, state: "PUBLISHED", sortOrder: 1 });
    const rows: [UpdatedAtTable, string][] = [
      ["app.events", EVENT_REF],
      ["app.faq_items", FAQ_REF],
      ["app.announcements", ANNOUNCEMENT_REF],
      ["app.sponsor_logos", LOGO_REF],
    ];
    for (const [table, ref] of rows) {
      await setUpdatedAtMicros(admin, table, ref, "2099-05-01T00:00:12.123456Z");
      expect(await readUpdatedAtMicros(admin, table, ref), table).toBe(
        "2099-05-01T00:00:12.123456Z",
      );
    }
    await expect(
      setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123Z"),
    ).rejects.toThrow(/six fraction digits/);
  });

  it("TC-DB-TIM-004-002 (f) timestampWireSql returns the wire value (the same under UTC, Asia/Tokyo and America/Los_Angeles session zones) only for an instant from 0001-01-01 to the end of 9999, the text 'out-of-range' for a BC instant, the year 10000, infinity and -infinity, and NULL for NULL (PG17 to_char alone shows a BC instant as an AD year and infinity as NULL)", async () => {
    const cases: [string | null, string | null][] = [
      ["'0044-03-15 12:00:00+00 BC'", "out-of-range"],
      ["'0001-01-01 00:00:00+00 BC'", "out-of-range"],
      ["'0001-01-01 00:00:00+00'", "0001-01-01T00:00:00.000Z"],
      ["'9999-12-31 23:59:59.9995+00'", "9999-12-31T23:59:59.999Z"],
      ["'9999-12-31 23:59:59.999999+00'", "9999-12-31T23:59:59.999Z"],
      ["'0001-12-31 23:59:59.999999+00 BC'", "out-of-range"],
      ["'10000-01-01 00:00:00+00'", "out-of-range"],
      ["'infinity'", "out-of-range"],
      ["'-infinity'", "out-of-range"],
      [null, null],
    ];
    await inRolledBackTransaction(async (client) => {
      // The wire value does not depend on the session TimeZone: the whole table is run under UTC and then again under two zones
      // on either side of UTC (SET LOCAL ends with the rolled-back transaction).
      for (const zone of [null, "Asia/Tokyo", "America/Los_Angeles"]) {
        if (zone !== null) await client.query(`SET LOCAL TimeZone = '${zone}'`);
        for (const [literal, expected] of cases) {
          const value = literal === null ? "NULL::timestamptz" : `${literal}::timestamptz`;
          const result = await client.query(
            `SELECT ${timestampWireSql("v")} AS wire FROM (VALUES (${value})) t(v)`,
          );
          const label = `${zone ?? "UTC"} ${String(literal)}`;
          expect(result.rows, label).toHaveLength(1);
          expect((result.rows[0] as { wire: string | null }).wire, label).toBe(expected);
        }
      }
    });
  });

  it("TC-DB-TIM-004-002 (g) updatedAtWireSql returns 'out-of-range' for an updated_at set to a BC instant, and the wire value again once it is set back (the harness setter accepts only AD micros, so the BC value is written directly)", async () => {
    await admin.query(
      "UPDATE app.faq_items SET updated_at = $2::timestamptz WHERE public_ref = $1::uuid",
      [FAQ_REF, "0044-03-15 12:00:00+00 BC"],
    );
    await inRolledBackTransaction(async (client) => {
      expect((await judge(client, null)).wire).toBe("out-of-range");
    });
    await setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123999Z");
    await inRolledBackTransaction(async (client) => {
      expect((await judge(client, null)).wire).toBe("2099-05-01T00:00:12.123Z");
    });
  });

  it("TC-DB-TIM-004-002 (h) a year-0000 expectation bound through expectedUpdatedAtParameter is null: no error and no row; 0001-01-01 is no error and no row either; the raw year-0000 text fails with SQLSTATE 22008 (why the helper is needed)", async () => {
    await setUpdatedAtMicros(admin, "app.faq_items", FAQ_REF, "2099-05-01T00:00:12.123999Z");
    const select = `SELECT public_ref FROM app.faq_items WHERE ${expectedUpdatedAtMatchSql("updated_at", 1)}`;
    await inRolledBackTransaction(async (client) => {
      // The control: the statement does select the row for its own wire value.
      const held = await client.query(select, [
        expectedUpdatedAtParameter("2099-05-01T00:00:12.123Z"),
      ]);
      expect(held.rows).toHaveLength(1);
      for (const value of ["0000-01-01T00:00:00.000Z", "0001-01-01T00:00:00.000Z"]) {
        const result = await client.query(select, [expectedUpdatedAtParameter(value)]);
        expect(result.rows, value).toHaveLength(0);
      }
    });
    // The failed statement aborts its transaction, so it has its own.
    await inRolledBackTransaction(async (client) => {
      await expect(client.query(select, ["0000-01-01T00:00:00.000Z"])).rejects.toMatchObject({
        code: "22008",
      });
    });
  });
});
