import { describe, expect, it } from "vitest";
import { isoUtcTimestampSchema } from "../../packages/api-contract/src/schemas/common.ts";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  expectedUpdatedAtParameter,
  timestampWireSql,
  updatedAtWireSql,
} from "../../packages/db/src/updated-at.ts";

// PR-L2-5-0 C1 (TC-DB-TIM-004-001, G1 / G5 SQL-injection surface): the four SQL functions of SPEC-100 DB-TIM-004 (UCR-100-007), H5 in
// packages/db/src/updated-at.ts, that the repositories of the public content administration build their constant statements from:
// the value an UPDATE sets `updated_at` to (always past the previous value even when the millisecond-truncated form is the same),
// the comparison with `expected_updated_at` on the value truncated to the millisecond, and the wire value of a column (truncated,
// never rounded). The fragments are code-defined: the column is a code-written identifier checked against a fixed form and the value
// is always a `$n` placeholder (SEC-API-018 / SEC-API-019), so a bad argument fails when the module is loaded, not on a request.
// Written before packages/db/src/updated-at.ts exists: every case fails until PR-L2-5-0 C3. The behaviour on the server is the case
// TC-DB-TIM-004-002 (tests/db/l2-5-0-updated-at.test.ts). expectedUpdatedAtOf is not tested: expected_updated_at is accepted in the
// canonical form only (PR #178 / #179), so no value needs classifying. Synthetic data only.

// The wire expression of a timestamp column (H5 timestampWireSql, shared by updatedAtWireSql): SPEC-110 section 10 allows years 0001
// to 9999 only, and PG17 to_char turns a BC instant into a four-digit AD year, a year of 10000 into five digits, and +-infinity
// into NULL, so a bare to_char would let those pass as a valid wire value (or as null). The CASE keeps NULL as NULL and returns the
// fixed text 'out-of-range' (which no response schema accepts, so the response is a 500) for every instant outside [0001, 10000).
const wire = (c: string): string =>
  `CASE WHEN ${c} IS NULL THEN NULL WHEN ${c} >= '0001-01-01 00:00:00+00'::timestamptz AND ${c} < '10000-01-01 00:00:00+00'::timestamptz THEN to_char(date_trunc('milliseconds', ${c}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE 'out-of-range' END`;

describe("TC-DB-TIM-004-001 the DB-TIM-004 fragments are exactly the specified expressions (SPEC-100 DB-TIM-004, SPEC-110 §10, §46.1 の 3)", () => {
  it("TC-DB-TIM-004-001 (a) advanceUpdatedAtSql gives greatest(transaction_timestamp(), date_trunc('milliseconds', <previous updated_at>) + interval '1 millisecond'), with updated_at by default and the given qualified column otherwise", () => {
    expect(advanceUpdatedAtSql()).toBe(
      "greatest(transaction_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')",
    );
    expect(advanceUpdatedAtSql("updated_at")).toBe(advanceUpdatedAtSql());
    expect(advanceUpdatedAtSql("f.updated_at")).toBe(
      "greatest(transaction_timestamp(), date_trunc('milliseconds', f.updated_at) + interval '1 millisecond')",
    );
  });

  it("TC-DB-TIM-004-001 (b) expectedUpdatedAtMatchSql compares the column truncated to the millisecond with the typed placeholder, in parentheses (NULL when the parameter is NULL)", () => {
    expect(expectedUpdatedAtMatchSql("f.updated_at", 2)).toBe(
      "(date_trunc('milliseconds', f.updated_at) = $2::timestamptz)",
    );
    expect(expectedUpdatedAtMatchSql("updated_at", 1)).toBe(
      "(date_trunc('milliseconds', updated_at) = $1::timestamptz)",
    );
    expect(expectedUpdatedAtMatchSql("e.updated_at", 65535)).toBe(
      "(date_trunc('milliseconds', e.updated_at) = $65535::timestamptz)",
    );
  });

  it("TC-DB-TIM-004-001 (c) updatedAtWireSql is the UTC wire form YYYY-MM-DDTHH:mm:ss.sssZ of the column truncated to the millisecond inside the years 0001-9999, NULL for NULL and 'out-of-range' otherwise (CASE around to_char of date_trunc, not a rounding cast)", () => {
    expect(updatedAtWireSql("f.updated_at")).toBe(wire("f.updated_at"));
    expect(updatedAtWireSql("updated_at")).toBe(wire("updated_at"));
  });

  it("TC-DB-TIM-004-001 (c-2) timestampWireSql gives the same expression for any lower-case column or <alias>.column, and updatedAtWireSql is timestampWireSql of updated_at", () => {
    expect(timestampWireSql("published_at")).toBe(wire("published_at"));
    expect(timestampWireSql("f.published_at")).toBe(wire("f.published_at"));
    expect(updatedAtWireSql("f.updated_at")).toBe(timestampWireSql("f.updated_at"));
    expect(timestampWireSql("updated_at")).toBe(updatedAtWireSql("updated_at"));
    expect(timestampWireSql("f.published_at")).not.toContain("\n");
  });

  it("TC-DB-TIM-004-001 (h) expectedUpdatedAtParameter turns a year-0000 value (canonical for the schema, refused by PG17 timestamptz) into null, so it matches no row (409), and returns every value of the years 0001-9999 unchanged", () => {
    for (const value of ["0000-01-01T00:00:00.000Z", "0000-12-31T23:59:59.999Z"]) {
      // The form is accepted by the request schema (it is not a 400); only the bound parameter differs.
      expect(isoUtcTimestampSchema.safeParse(value).success, value).toBe(true);
      expect(expectedUpdatedAtParameter(value), value).toBeNull();
    }
    for (const value of [
      "0001-01-01T00:00:00.000Z",
      "2099-05-01T00:00:12.123Z",
      "9999-12-31T23:59:59.999Z",
    ])
      expect(expectedUpdatedAtParameter(value), value).toBe(value);
  });

  it("TC-DB-TIM-004-001 (c-3) the fixed text 'out-of-range' is not accepted by isoUtcTimestampSchema, so a response that carries it fails validation (500), while a wire value is accepted", () => {
    expect(isoUtcTimestampSchema.safeParse("out-of-range").success).toBe(false);
    expect(isoUtcTimestampSchema.safeParse("2099-05-01T00:00:12.123Z").success).toBe(true);
    expect(isoUtcTimestampSchema.safeParse("0001-01-01T00:00:00.000Z").success).toBe(true);
    expect(isoUtcTimestampSchema.safeParse("9999-12-31T23:59:59.999Z").success).toBe(true);
    expect(timestampWireSql("c")).toContain("'out-of-range'");
  });

  it("TC-DB-TIM-004-001 (d) the only dollar sign of a fragment is the placeholder of the match; the other three have none, and no fragment holds a quote that is not part of the fixed text, a semicolon or a comment", () => {
    expect(advanceUpdatedAtSql("f.updated_at")).not.toContain("$");
    expect(updatedAtWireSql("f.updated_at")).not.toContain("$");
    expect(timestampWireSql("f.published_at")).not.toContain("$");
    const match = expectedUpdatedAtMatchSql("f.updated_at", 3);
    expect(match.match(/\$/g)).toHaveLength(1);
    expect(match).toContain("$3::timestamptz");
    for (const fragment of [
      advanceUpdatedAtSql("f.updated_at"),
      match,
      updatedAtWireSql("f.updated_at"),
      timestampWireSql("f.published_at"),
    ]) {
      expect(fragment).not.toMatch(/;|--|\/\*/);
    }
  });
});

describe("TC-DB-TIM-004-001 a column outside the form of its function (updated_at or <alias>.updated_at; <identifier> or <alias>.<identifier> for timestampWireSql), and a parameter that is not a placeholder number, fail with a fixed message that holds no value (SEC-API-018, SEC-API-019)", () => {
  // Not a column reference of either form: bad for all four functions.
  const BAD_FORMS = [
    "updated_at ",
    " updated_at",
    "F.updated_at",
    "f.UPDATED_AT",
    '"f".updated_at',
    "f.updated_at; --",
    "f.updated_at)",
    "f.updated_at\n",
    "f. updated_at",
    "a.b.updated_at",
    "1f.updated_at",
    "_f.updated_at",
    "f-g.updated_at",
    ".updated_at",
    "f.updated_at, 1",
    "",
  ];
  // updated_at functions accept only updated_at; timestampWireSql accepts any identifier, so created_at is bad only for the former.
  const BAD_COLUMNS = ["created_at", ...BAD_FORMS];
  const BAD_TIMESTAMP_COLUMNS = [
    ...BAD_FORMS,
    "published_at ",
    " published_at",
    "f.PUBLISHED_AT",
    "f.published_at; --",
    "f.published_at)",
    "f.published_at\n",
    "a.b.published_at",
    "1published_at",
    "_published_at",
    "f.1published_at",
    "f.published-at",
    `${"a".repeat(64)}`,
    `f.${"a".repeat(64)}`,
    `${"a".repeat(64)}.published_at`,
  ];

  it("TC-DB-TIM-004-001 (e) each of the three updated_at functions throws an Error for a column outside the fixed form, and the message does not echo the column", () => {
    const functions: { name: string; call: (column: string) => string }[] = [
      { name: "advanceUpdatedAtSql", call: (c) => advanceUpdatedAtSql(c as never) },
      { name: "expectedUpdatedAtMatchSql", call: (c) => expectedUpdatedAtMatchSql(c as never, 1) },
      { name: "updatedAtWireSql", call: (c) => updatedAtWireSql(c as never) },
    ];
    for (const { name, call } of functions)
      for (const column of BAD_COLUMNS) {
        let thrown: unknown;
        try {
          call(column);
        } catch (error) {
          thrown = error;
        }
        expect(thrown, `${name} ${JSON.stringify(column)}`).toBeInstanceOf(Error);
        const message = (thrown as Error).message;
        expect(message.length, `${name} message`).toBeGreaterThan(0);
        if (column.length > 4) expect(message, `${name} message`).not.toContain(column);
        expect(message, name).not.toMatch(/[$;)]/);
      }
  });

  it("TC-DB-TIM-004-001 (e-2) timestampWireSql throws an Error for a column outside <identifier> or <alias>.<identifier> (lower-case, at most 63 characters), with a message that does not echo the column; it accepts created_at and a 63-character identifier", () => {
    for (const column of BAD_TIMESTAMP_COLUMNS) {
      let thrown: unknown;
      try {
        timestampWireSql(column as never);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(column)).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toBe("Invalid timestamp SQL fragment: column");
    }
    const id63 = `a${"b".repeat(62)}`;
    expect(timestampWireSql("created_at")).toBe(wire("created_at"));
    expect(timestampWireSql(id63 as never)).toBe(wire(id63));
    expect(timestampWireSql(`${id63}.${id63}` as never)).toBe(wire(`${id63}.${id63}`));
  });

  it("TC-DB-TIM-004-001 (f) an alias is a lower-case identifier of at most 63 characters: 63 is accepted and 64 is not", () => {
    const alias63 = `a${"b".repeat(62)}`;
    expect(advanceUpdatedAtSql(`${alias63}.updated_at`)).toContain(`${alias63}.updated_at`);
    expect(() => advanceUpdatedAtSql(`${alias63}b.updated_at` as never)).toThrow(Error);
    expect(advanceUpdatedAtSql("t_1.updated_at")).toContain("t_1.updated_at");
  });

  it("TC-DB-TIM-004-001 (g) the parameter is an integer from 1 to 65535: 0, -1, 1.5, 65536, NaN, Infinity, a numeric string and undefined throw; 1 and 65535 are accepted", () => {
    for (const parameter of [
      0,
      -1,
      1.5,
      65536,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2",
      undefined,
      null,
    ]) {
      let thrown: unknown;
      try {
        expectedUpdatedAtMatchSql("f.updated_at", parameter as never);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, String(parameter)).toBeInstanceOf(Error);
      expect((thrown as Error).message, String(parameter)).not.toMatch(/\$\d|NaN|Infinity/);
    }
    expect(expectedUpdatedAtMatchSql("f.updated_at", 1)).toContain("$1::timestamptz");
    expect(expectedUpdatedAtMatchSql("f.updated_at", 65535)).toContain("$65535::timestamptz");
  });
});
