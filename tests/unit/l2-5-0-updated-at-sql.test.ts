import { describe, expect, it } from "vitest";
import {
  advanceUpdatedAtSql,
  expectedUpdatedAtMatchSql,
  updatedAtWireSql,
} from "../../packages/db/src/updated-at.ts";

// PR-L2-5-0 C1 (TC-DB-TIM-004-001, G1 / G5 SQL-injection surface): the three SQL fragments of SPEC-100 DB-TIM-004 (UCR-100-007), H5 in
// packages/db/src/updated-at.ts, that the repositories of the public content administration build their constant statements from:
// the value an UPDATE sets `updated_at` to (always past the previous value even when the millisecond-truncated form is the same),
// the comparison with `expected_updated_at` on the value truncated to the millisecond, and the wire value of a column (truncated,
// never rounded). The fragments are code-defined: the column is a code-written identifier checked against a fixed form and the value
// is always a `$n` placeholder (SEC-API-018 / SEC-API-019), so a bad argument fails when the module is loaded, not on a request.
// Written before packages/db/src/updated-at.ts exists: every case fails until PR-L2-5-0 C3. The behaviour on the server is the case
// TC-DB-TIM-004-002 (tests/db/l2-5-0-updated-at.test.ts). expectedUpdatedAtOf is not tested: expected_updated_at is accepted in the
// canonical form only (PR #178 / #179), so no value needs classifying. Synthetic data only.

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

  it("TC-DB-TIM-004-001 (c) updatedAtWireSql is the UTC wire form YYYY-MM-DDTHH:mm:ss.sssZ of the column truncated to the millisecond (to_char of date_trunc, not a rounding cast)", () => {
    expect(updatedAtWireSql("f.updated_at")).toBe(
      "to_char(date_trunc('milliseconds', f.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    );
    expect(updatedAtWireSql("updated_at")).toBe(
      "to_char(date_trunc('milliseconds', updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    );
  });

  it("TC-DB-TIM-004-001 (d) the only dollar sign of a fragment is the placeholder of the match; the other two have none, and no fragment holds a quote that is not part of the fixed text, a semicolon or a comment", () => {
    expect(advanceUpdatedAtSql("f.updated_at")).not.toContain("$");
    expect(updatedAtWireSql("f.updated_at")).not.toContain("$");
    const match = expectedUpdatedAtMatchSql("f.updated_at", 3);
    expect(match.match(/\$/g)).toHaveLength(1);
    expect(match).toContain("$3::timestamptz");
    for (const fragment of [
      advanceUpdatedAtSql("f.updated_at"),
      match,
      updatedAtWireSql("f.updated_at"),
    ]) {
      expect(fragment).not.toMatch(/;|--|\/\*/);
    }
  });
});

describe("TC-DB-TIM-004-001 a column that is not updated_at or <alias>.updated_at, and a parameter that is not a placeholder number, fail with a fixed message that holds no value (SEC-API-018, SEC-API-019)", () => {
  const BAD_COLUMNS = [
    "created_at",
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

  it("TC-DB-TIM-004-001 (e) each of the three fragments throws an Error for a column outside the fixed form, and the message does not echo the column", () => {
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
