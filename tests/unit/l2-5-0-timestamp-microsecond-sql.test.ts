import { describe, expect, it } from "vitest";
import { isoUtcTimestampSchema } from "../../packages/api-contract/src/schemas/common.ts";
import { timestampMicrosecondSql, timestampWireSql } from "../../packages/db/src/updated-at.ts";

// Issue #184 (TC-DB-TIM-004-004, G1 / G5 SQL-injection surface): the microsecond fragment of packages/db/src/updated-at.ts, used
// for the cursor sort key (API-QRY-005) and the Receipt version of API-WHK-001. It keeps NULL, shows all six fractional digits of
// an instant in the years 0001-9999 (never truncated) and renders every other instant as the fixed text 'out-of-range', which the
// cursor encoder and the version check refuse. The column is a code-written identifier (SEC-API-018 / SEC-API-019). Written
// before the function exists: every case fails until Issue #184 is implemented. The server behaviour is TC-DB-TIM-004-005.

const micro = (c: string): string =>
  `CASE WHEN ${c} IS NULL THEN NULL WHEN ${c} >= '0001-01-01 00:00:00+00'::timestamptz AND ${c} < '10000-01-01 00:00:00+00'::timestamptz THEN to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE 'out-of-range' END`;
/** The position format of the list cursor and of the Receipt version. */
const MICROSECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

describe("TC-DB-TIM-004-004 the microsecond fragment is exactly the specified expression (SPEC-110 §10, API-QRY-005, SEC-API-018, SEC-API-019)", () => {
  it("TC-DB-TIM-004-004 (a) it is a CASE around to_char with .US and no date_trunc, for a plain column and for <alias>.column", () => {
    for (const column of ["updated_at", "o.created_at", "ra.granted_at", "a".repeat(63)])
      expect(timestampMicrosecondSql(column)).toBe(micro(column));
    expect(timestampMicrosecondSql("c")).not.toContain("date_trunc");
    expect(timestampMicrosecondSql("c")).not.toContain("$");
    expect(timestampMicrosecondSql("c")).not.toMatch(/;|--|\/\*|\n/);
  });

  it("TC-DB-TIM-004-004 (b) 'out-of-range' is neither a microsecond position nor an isoUtc value, and the millisecond fragment is unchanged", () => {
    expect(timestampMicrosecondSql("c")).toContain("'out-of-range'");
    expect("out-of-range").not.toMatch(MICROSECOND_UTC);
    expect(isoUtcTimestampSchema.safeParse("out-of-range").success).toBe(false);
    expect(timestampWireSql("c")).toContain("date_trunc('milliseconds', c)");
    expect(timestampWireSql("c")).toContain('.MS"Z"');
  });

  it.each([
    "",
    "updated_at ",
    " updated_at",
    "F.updated_at",
    "f.UPDATED_AT",
    '"f".updated_at',
    "f.updated_at; --",
    "f.updated_at)",
    "f.updated_at\n",
    "a.b.updated_at",
    "1f.updated_at",
    "_f.updated_at",
    "f-g.updated_at",
    ".updated_at",
    "f.updated_at, 1",
    "a".repeat(64),
  ])(
    "TC-DB-TIM-004-004 (c) the column %j is refused with a fixed message that holds no value",
    (column) => {
      let thrown: unknown;
      try {
        timestampMicrosecondSql(column);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe("Invalid timestamp SQL fragment: column");
    },
  );
});
