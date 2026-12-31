import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../../apps/api/src/api/routes.ts";
import * as initialDataInput from "../../packages/db/src/initial-data/input.ts";
import { parseInitialDataInput } from "../../packages/db/src/initial-data/input.ts";
import {
  classifySeedFailure,
  outcomeExitCode,
  outcomeLogFields,
} from "../../packages/db/src/initial-data/seed.ts";
import { createLogger, EVENT_NAMES } from "../../packages/observability/src/index.ts";
import {
  buildCompleteInitialDataInput,
  buildGoodsInput,
  buildInitialDataInput,
  type InitialDataInput,
  newMarker,
  sensitiveValues,
  withSalesCurrency,
} from "../harness/db/initial-data.ts";
import { lineBreakNames, singleLineNames } from "../harness/event-name-cases.ts";

// PR-SEED C1 (SPEC-170 §22.1 TST-SEED-001/003/005, SPEC-100 §13.5 DB-SEED-003, SPEC-180 §45.3
// INF-SEED-001/002/004/005/006). Input values are synthetic. Every rejection must carry an error code
// only: no input value, key name or parser message (INF-SEED-005, TST-UNT-003).

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const INVALID = { ok: false, errorCode: "INITIAL_DATA_INPUT_INVALID" };
const MISSING = { ok: false, errorCode: "INITIAL_DATA_INPUT_MISSING" };

type Mutator = (input: InitialDataInput) => unknown;
const offering0 = (input: InitialDataInput) =>
  input.entry_ticket_offerings[0] as Record<string, unknown>;

function expectRejected(raw: string | undefined, expected: object, secrets: string[]) {
  const result = parseInitialDataInput(raw);
  expect(result).toEqual(expected);
  expect(Object.keys(result).sort()).toEqual(["errorCode", "ok"]);
  const text = JSON.stringify(result);
  for (const secret of secrets) expect(text).not.toContain(secret);
}

describe("TC-TST-SEED-001-004 fields the command never accepts as input (DB-SEED-003)", () => {
  const forbidden: [string, unknown][] = [
    ["sale_control_state", "ENABLED"],
    ["held_quantity", 0],
    ["committed_quantity", 0],
    ["id", 1],
    ["public_ref", "00000000-0000-4000-8000-000000000001"],
    ["event_id", 1],
    ["business_timezone", "Asia/Tokyo"],
    ["created_at", "2030-01-01T00:00:00Z"],
    ["updated_at", "2030-01-01T00:00:00Z"],
  ];

  it("TC-TST-SEED-001-004 the baseline input is accepted, so each rejection below is caused by the key", () => {
    expect(parseInitialDataInput(JSON.stringify(buildInitialDataInput())).ok).toBe(true);
  });

  for (const [key, value] of forbidden) {
    it(`TC-TST-SEED-001-004 ${key} in the Event object is rejected without echoing the value`, () => {
      const input = buildInitialDataInput();
      input.event[key] = value;
      expectRejected(JSON.stringify(input), INVALID, [...sensitiveValues(input)]);
    });
    it(`TC-TST-SEED-001-004 ${key} in an Offering object is rejected without echoing the value`, () => {
      const input = buildInitialDataInput();
      offering0(input)[key] = value;
      expectRejected(JSON.stringify(input), INVALID, [...sensitiveValues(input)]);
    });
  }

  it("TC-TST-SEED-001-004 the second Offering is validated as strictly as the first", () => {
    const input = buildInitialDataInput();
    (input.entry_ticket_offerings[1] as Record<string, unknown>).sale_control_state = "ENABLED";
    expectRejected(JSON.stringify(input), INVALID, sensitiveValues(input));
  });
});

describe("TC-TST-SEED-003-001 input validation (DB-SEED-003: strict, same conditions as the CHECKs)", () => {
  const accepted: [string, Mutator][] = [
    ["every column set", () => buildInitialDataInput()],
    ["nullable columns left out", () => buildInitialDataInput({ variant: "minimal" })],
    [
      "nullable columns explicitly null",
      () =>
        buildInitialDataInput({
          event: {
            summary: null,
            starts_at: null,
            ends_at: null,
            venue_name: null,
            venue_details: null,
            access_information: null,
            participant_notices: null,
          },
          offering: () => ({ description: null, checkin_opens_at: null, checkin_closes_at: null }),
          variant: "minimal",
        }),
    ],
    [
      "a numeric offset and a millisecond fraction",
      () =>
        buildInitialDataInput({
          event: { starts_at: "2030-05-10T18:00:00.5+09:00", ends_at: "2030-05-10T21:00:00.123Z" },
        }),
    ],
    [
      "zero amount and capacity at the column limits",
      () =>
        buildInitialDataInput({
          offering: () => ({ unit_amount: 0, sales_capacity: 0, purchase_limit: 2147483647 }),
        }),
    ],
    [
      "capacity at the int4 maximum",
      () => buildInitialDataInput({ offering: () => ({ sales_capacity: 2147483647 }) }),
    ],
    [
      "an Event with only the start",
      () => buildInitialDataInput({ event: { ends_at: undefined } }),
    ],
    ["one Offering", () => buildInitialDataInput({ offeringCount: 1 })],
    ["many Offerings (no upper bound)", () => buildInitialDataInput({ offeringCount: 120 })],
  ];
  for (const [label, build] of accepted) {
    it(`TC-TST-SEED-003-001 accepts ${label}`, () => {
      const result = parseInitialDataInput(JSON.stringify(build(buildInitialDataInput())));
      expect(result.ok).toBe(true);
    });
  }

  const rejected: [string, Mutator][] = [
    ["an unknown top-level key", (i) => ({ ...i, extra: true })],
    ["an unknown Event key", (i) => ({ ...i, event: { ...i.event, extra: true } })],
    [
      "an unknown Offering key",
      (i) => ({
        ...i,
        entry_ticket_offerings: [
          { ...offering0(i), extra: true },
          ...i.entry_ticket_offerings.slice(1),
        ],
      }),
    ],
    ["a missing event", (i) => ({ entry_ticket_offerings: i.entry_ticket_offerings })],
    ["missing entry_ticket_offerings", (i) => ({ event: i.event })],
    ["an empty Offering array", (i) => ({ ...i, entry_ticket_offerings: [] })],
    [
      "an Offering object instead of an array",
      (i) => ({ ...i, entry_ticket_offerings: offering0(i) }),
    ],
    ["a string instead of the Offering array", (i) => ({ ...i, entry_ticket_offerings: "none" })],
    ["a non-object Offering element", (i) => ({ ...i, entry_ticket_offerings: [offering0(i), 3] })],
    ["a null Offering element", (i) => ({ ...i, entry_ticket_offerings: [null] })],
    ["an Event array", (i) => ({ ...i, event: [i.event] })],
    ["a null Event", (i) => ({ ...i, event: null })],
    ["an empty Event name", (i) => ({ ...i, event: { ...i.event, name: "" } })],
    ["a numeric Event name", (i) => ({ ...i, event: { ...i.event, name: 7 } })],
    ["a null Event name", (i) => ({ ...i, event: { ...i.event, name: null } })],
    [
      "an Event name that is a lone surrogate",
      (i) => ({ ...i, event: { ...i.event, name: "\ud800" } }),
    ],
    [
      "a lone surrogate in an optional Event text",
      (i) => ({ ...i, event: { ...i.event, venue_details: "x\udc00y" } }),
    ],
    [
      "a lone surrogate in an Offering description",
      (i) => ({ ...i, entry_ticket_offerings: [{ ...offering0(i), description: "\ud83d" }] }),
    ],
    [
      "an Event name containing a NUL character (PostgreSQL text cannot hold it)",
      (i) => ({ ...i, event: { ...i.event, name: "a\u0000b" } }),
    ],
    [
      "a NUL character in an Offering description",
      (i) => ({ ...i, entry_ticket_offerings: [{ ...offering0(i), description: "x\u0000y" }] }),
    ],
    [
      "an Event whose starts_at equals ends_at",
      (i) => ({
        ...i,
        event: { ...i.event, starts_at: "2030-05-10T18:00:00Z", ends_at: "2030-05-10T18:00:00Z" },
      }),
    ],
    [
      "an Event whose starts_at is after ends_at",
      (i) => ({
        ...i,
        event: { ...i.event, starts_at: "2030-05-10T18:00:00Z", ends_at: "2030-05-10T17:59:59Z" },
      }),
    ],
    [
      "an Event period equal only after the offsets are applied",
      (i) => ({
        ...i,
        event: {
          ...i.event,
          starts_at: "2030-05-10T18:00:00+09:00",
          ends_at: "2030-05-10T09:00:00Z",
        },
      }),
    ],
    [
      "sales_starts_at equal to sales_ends_at",
      (i) => ({
        ...i,
        entry_ticket_offerings: [
          {
            ...offering0(i),
            sales_starts_at: "2030-04-01T00:00:00Z",
            sales_ends_at: "2030-04-01T00:00:00Z",
          },
        ],
      }),
    ],
    [
      "sales_starts_at after sales_ends_at",
      (i) => ({
        ...i,
        entry_ticket_offerings: [
          {
            ...offering0(i),
            sales_starts_at: "2030-05-01T00:00:00Z",
            sales_ends_at: "2030-04-01T00:00:00Z",
          },
        ],
      }),
    ],
    [
      "checkin_opens_at equal to checkin_closes_at",
      (i) => ({
        ...i,
        entry_ticket_offerings: [
          {
            ...offering0(i),
            checkin_opens_at: "2030-05-10T16:30:00Z",
            checkin_closes_at: "2030-05-10T16:30:00Z",
          },
        ],
      }),
    ],
    [
      "checkin_opens_at after checkin_closes_at",
      (i) => ({
        ...i,
        entry_ticket_offerings: [
          {
            ...offering0(i),
            checkin_opens_at: "2030-05-10T17:30:00Z",
            checkin_closes_at: "2030-05-10T16:30:00Z",
          },
        ],
      }),
    ],
    ["a negative unit_amount", (i) => offeringWith(i, { unit_amount: -1 })],
    ["a negative sales_capacity", (i) => offeringWith(i, { sales_capacity: -1 })],
    ["a zero purchase_limit", (i) => offeringWith(i, { purchase_limit: 0 })],
    ["a purchase_limit above int4", (i) => offeringWith(i, { purchase_limit: 2147483648 })],
    ["a sales_capacity above int4", (i) => offeringWith(i, { sales_capacity: 2147483648 })],
    ["a fractional unit_amount", (i) => offeringWith(i, { unit_amount: 1.5 })],
    ["a string unit_amount", (i) => offeringWith(i, { unit_amount: "7351912" })],
    ["a null unit_amount", (i) => offeringWith(i, { unit_amount: null })],
    ["a boolean purchase_limit", (i) => offeringWith(i, { purchase_limit: true })],
    ["a lowercase currency", (i) => offeringWith(i, { currency: "jpy" })],
    ["a four letter currency", (i) => offeringWith(i, { currency: "JPYX" })],
    ["a two letter currency", (i) => offeringWith(i, { currency: "JP" })],
    ["a numeric currency", (i) => offeringWith(i, { currency: 392 })],
    ["a null Offering name", (i) => offeringWith(i, { name: null })],
    // UCR-030-005 (SPEC-030 BR-SAL-010, SPEC-100 DB-SEED-003 / DB-SAL-003): a sale name is no longer free of a
    // length rule. This case accepted an empty Offering name while the database had no CHECK on the name; the
    // specification now requires 1 to 200 code points, so an empty name is rejected like any other violation.
    ["an empty Offering name (BR-SAL-010)", (i) => offeringWith(i, { name: "" })],
    [
      "a timestamp without an offset",
      (i) => offeringWith(i, { sales_starts_at: "2030-04-01T00:00:00" }),
    ],
    ["a date-only timestamp", (i) => offeringWith(i, { sales_starts_at: "2030-04-01" })],
    [
      "a non-existent calendar date",
      (i) => offeringWith(i, { sales_starts_at: "2030-13-40T00:00:00Z" }),
    ],
    [
      "a fraction with more than three digits",
      (i) => offeringWith(i, { sales_starts_at: "2030-04-01T00:00:00.1234Z" }),
    ],
    ["a numeric timestamp", (i) => offeringWith(i, { sales_starts_at: 1900000000000 })],
    [
      "a timestamp with surrounding spaces",
      (i) => offeringWith(i, { sales_ends_at: " 2030-05-10T08:00:00Z" }),
    ],
  ];
  for (const [label, build] of rejected) {
    it(`TC-TST-SEED-003-001 rejects ${label} with an error code only`, () => {
      const base = buildInitialDataInput({ marker: newMarker() });
      const raw = JSON.stringify(build(base));
      expectRejected(raw, INVALID, sensitiveValues(base));
    });
  }

  it("TC-TST-SEED-003-001 rejects an integer beyond Number.MAX_SAFE_INTEGER", () => {
    const base = buildInitialDataInput();
    const raw = JSON.stringify(base).replace(/"unit_amount":\d+/, '"unit_amount":9007199254740993');
    expect(raw).toContain("9007199254740993");
    expectRejected(raw, INVALID, sensitiveValues(base));
  });

  // JSON.parse rounds a number before any check sees it: 1000.00000000000001 becomes 1000 and
  // -1e-400 becomes -0. The number is checked in the form it was written (DB-SEED-003: strict, no
  // guessed value), so only a plain integer literal is accepted.
  const numberSpellings: [string, string][] = [
    ["a fraction too small for a double", "1000.00000000000001"],
    ["a negative value that underflows to zero", "-1e-400"],
    ["an exponent form of an integer", "1e3"],
    ["an integer with a zero fraction", "1000.0"],
    ["a negative zero", "-0"],
  ];
  for (const [label, spelling] of numberSpellings) {
    it(`TC-TST-SEED-003-001 rejects ${label} (${spelling}) as written, not as JSON.parse rounds it`, () => {
      const base = buildInitialDataInput();
      const raw = JSON.stringify(base).replace(/"unit_amount":\d+/, `"unit_amount":${spelling}`);
      expect(raw).toContain(`"unit_amount":${spelling}`);
      expectRejected(raw, INVALID, sensitiveValues(base));
    });
  }

  it("TC-TST-SEED-003-001 rejects a __proto__ key (own property created by JSON.parse)", () => {
    const base = buildInitialDataInput();
    const raw = JSON.stringify(base).replace('"event":{', '"event":{"__proto__":{"polluted":1},');
    expect(raw).toContain("__proto__");
    expectRejected(raw, INVALID, sensitiveValues(base));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("TC-TST-SEED-003-001 text that is not JSON is rejected and the parser message is not carried", () => {
    const marker = newMarker();
    for (const raw of [
      "not json {",
      `{"event": ${marker}`,
      `{"event":{"name":"${marker}",}`,
      "[]",
      "null",
      "3",
      '"text"',
      "true",
    ]) {
      expectRejected(raw, INVALID, [marker, "JSON", "position", "Unexpected", "token"]);
    }
  });

  it("TC-TST-SEED-003-001 an absent or empty input is reported as missing, not invalid (INF-SEED-004)", () => {
    expectRejected(undefined, MISSING, []);
    expectRejected("", MISSING, []);
  });
});

function offeringWith(input: InitialDataInput, patch: Record<string, unknown>): unknown {
  return {
    ...input,
    entry_ticket_offerings: [
      { ...offering0(input), ...patch },
      ...input.entry_ticket_offerings.slice(1),
    ],
  };
}

describe("TC-TST-SEED-005-001 the repository example is synthetic (DB-SEED-006, INF-SEED-002)", () => {
  const path = `${REPO}packages/db/seed/initial-data.example.json`;
  const text = readFileSync(path, "utf8");
  const example = JSON.parse(text) as InitialDataInput;
  const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;

  it("TC-TST-SEED-005-001 parses with the command's own strict parser: one Event, Offerings, Goods and Karaoke", () => {
    expect(parseInitialDataInput(text).ok).toBe(true);
    expect(Object.keys(example).sort()).toEqual([
      "entry_ticket_offerings",
      "event",
      "goods",
      "karaoke",
    ]);
    expect(example.entry_ticket_offerings.length).toBeGreaterThanOrEqual(2);
    // UCR-180-007: the example shows every target filled in (null would defer it).
    expect(example.goods?.length).toBeGreaterThanOrEqual(1);
    expect(example.karaoke?.exclusive_scopes.length).toBeGreaterThanOrEqual(1);
    expect(example.karaoke?.slot_windows.length).toBeGreaterThanOrEqual(1);
  });

  it("TC-TST-SEED-005-001 every free-text value says it is synthetic data and sits in a fictional year", () => {
    const strings: [string, string][] = [];
    const visit = (path: string, value: unknown) => {
      if (typeof value === "string") strings.push([path, value]);
      else if (Array.isArray(value))
        for (const [index, item] of value.entries()) visit(`${path}[${index}]`, item);
      else if (value && typeof value === "object")
        for (const [key, item] of Object.entries(value)) visit(`${path}.${key}`, item);
    };
    visit("$", example);
    expect(strings.length).toBeGreaterThan(4);
    for (const [path, value] of strings) {
      if (TIMESTAMP.test(value)) {
        expect(value, path).toMatch(/^2030-/);
      } else if (!/^[A-Z]{3}$/.test(value)) {
        expect(value, path).toContain("合成データ");
      }
    }
  });

  it("TC-TST-SEED-005-001 holds no URL, no phone-number shape, and only reserved e-mail domains", () => {
    expect(text).not.toMatch(/https?:\/\//i);
    expect(text).not.toMatch(/\b0\d{1,4}-\d{1,4}-\d{3,4}\b/);
    expect(text).not.toMatch(/\+\d{1,3}[ -]?\d{2,4}[ -]?\d{3,4}/);
    for (const match of text.matchAll(/[\w.+-]+@([\w.-]+)/g)) {
      expect(match[1], "e-mail domain").toMatch(
        /(^|\.)(example\.(com|net|org)|[a-z]+\.(test|invalid|example))$/i,
      );
    }
  });
});

describe("TC-TST-SEED-005-003 no migration inserts a row of an initial data target (INF-SEED-001, DB-SEED-007, UCR-180-007)", () => {
  const INSERT_TARGET =
    /\binsert\s+into\s+(?:"?app"?\s*\.\s*)?"?(events|entry_ticket_offerings|goods|goods_inventory|karaoke_sales_configurations|karaoke_exclusive_scopes|karaoke_slots)"?(?![\w])/i;
  const stripComments = (sql: string) =>
    sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

  it("TC-TST-SEED-005-003 the detector matches the spellings it must catch and ignores comments", () => {
    for (const sample of [
      "INSERT INTO app.events (name) VALUES ('x')",
      'insert   into\n  "app"."events" (name) values (\'x\')',
      'Insert Into app . "entry_ticket_offerings" DEFAULT VALUES',
      "INSERT INTO entry_ticket_offerings (name) VALUES ('x')",
      "INSERT INTO app.goods (name) VALUES ('x')",
      'insert into "app"."goods_inventory" (goods_id) values (1)',
      "INSERT INTO app.karaoke_sales_configurations (name) VALUES ('x')",
      "INSERT INTO app.karaoke_exclusive_scopes (name) VALUES ('x')",
      "INSERT INTO karaoke_slots (state) VALUES ('AVAILABLE')",
    ])
      expect(stripComments(sample)).toMatch(INSERT_TARGET);
    for (const sample of [
      "-- INSERT INTO app.events (name) VALUES ('x')",
      "/* INSERT INTO app.events */ SELECT 1",
      "INSERT INTO app.events_archive (name) VALUES ('x')",
    ])
      expect(stripComments(sample)).not.toMatch(INSERT_TARGET);
  });

  it("TC-TST-SEED-005-003 the committed migrations contain no such INSERT", () => {
    const dir = `${REPO}packages/db/migrations`;
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const sql = stripComments(readFileSync(`${dir}/${file}`, "utf8"));
      expect(sql, file).not.toMatch(INSERT_TARGET);
    }
  });
});

describe("TC-TST-SEED-005-005 the Business API has no Event or Offering creation route (INF-SEED-001, INF-SEED-006)", () => {
  it("TC-TST-SEED-005-005 admin event and entry-offerings routes expose only GET and PATCH", () => {
    for (const route of ROUTES) {
      if (
        route.path === "/api/v1/admin/event" ||
        route.path.startsWith("/api/v1/admin/event/") ||
        route.path === "/api/v1/admin/entry-offerings" ||
        route.path.startsWith("/api/v1/admin/entry-offerings/")
      )
        expect(["GET", "PATCH"], `${route.method} ${route.path}`).toContain(route.method);
    }
  });

  it("TC-TST-SEED-005-005 no registered route creates or replaces Goods, a Karaoke Sales Configuration or an Exclusive Scope (UCR-180-007)", () => {
    for (const route of ROUTES) {
      if (
        /(^|\/)goods(\/|$)/.test(route.path) ||
        /\/karaoke\/(sales-configurations|exclusive-scopes)(\/|$)/.test(route.path)
      )
        expect(["POST", "PUT"], `${route.method} ${route.path}`).not.toContain(route.method);
    }
  });

  it("TC-TST-SEED-005-005 no registered route creates or replaces an event or an offering", () => {
    for (const route of ROUTES) {
      if (/(^|\/)(events?|entry-offerings?)(\/|$)/.test(route.path))
        expect(["POST", "PUT", "DELETE"], `${route.method} ${route.path}`).not.toContain(
          route.method,
        );
    }
  });
});

describe("TC-TST-SEED-005-006 the result to exit code and log correspondence (INF-SEED-004, INF-SEED-005)", () => {
  const EXECUTION_ID = "00000000-0000-4000-8000-000000000a01";
  // Superset shapes: the fields the plan names for each outcome. `outcome` names the variant.
  const outcomes = {
    CREATED: {
      outcome: "CREATED",
      created: { events: ["00000000-0000-4000-8000-000000000b01"], entry_ticket_offerings: [] },
      auditEventIds: ["00000000-0000-4000-8000-000000000c01"],
      operationExecutionId: EXECUTION_ID,
    },
    NOOP: { outcome: "NOOP" },
    FAILED_PERMANENT: {
      outcome: "FAILED",
      failureClass: "PERMANENT_FAILURE",
      errorCode: "INITIAL_DATA_INPUT_INVALID",
    },
    FAILED_TEMPORARY: {
      outcome: "FAILED",
      failureClass: "TEMPORARY_FAILURE",
      errorCode: "DATABASE_TEMPORARY_FAILURE",
    },
    FAILED_CONSISTENCY: {
      outcome: "FAILED",
      failureClass: "CONSISTENCY_FAILURE",
      errorCode: "INITIAL_DATA_EVENT_NOT_UNIQUE",
    },
    UNKNOWN_RESULT: { outcome: "UNKNOWN_RESULT", errorCode: "COMMIT_RESULT_UNKNOWN" },
  };
  type Arg = Parameters<typeof outcomeExitCode>[0];
  const exit = (key: keyof typeof outcomes) => outcomeExitCode(outcomes[key] as unknown as Arg);
  const fields = (key: keyof typeof outcomes) => outcomeLogFields(outcomes[key] as unknown as Arg);

  it("TC-TST-SEED-005-006 CREATED and NOOP exit 0, FAILED exits 2, UNKNOWN_RESULT exits 3", () => {
    expect(exit("CREATED")).toBe(0);
    expect(exit("NOOP")).toBe(0);
    for (const key of ["FAILED_PERMANENT", "FAILED_TEMPORARY", "FAILED_CONSISTENCY"] as const)
      expect(exit(key)).toBe(2);
    expect(exit("UNKNOWN_RESULT")).toBe(3);
  });

  it("TC-TST-SEED-005-006 FAILED and UNKNOWN_RESULT are non-zero, differ, and avoid 1 (the Node crash code)", () => {
    const failed = exit("FAILED_PERMANENT");
    const unknown = exit("UNKNOWN_RESULT");
    expect(failed).not.toBe(unknown);
    for (const code of [failed, unknown]) {
      expect(code).not.toBe(0);
      expect(code).not.toBe(1);
    }
  });

  it("TC-TST-SEED-005-006 result, failure_class and level follow INF-SEED-005 and SPEC-160 §17", () => {
    expect(fields("CREATED")).toMatchObject({
      result: "SUCCESS",
      failure_class: "SUCCESS",
      level: "INFO",
    });
    expect(fields("NOOP")).toMatchObject({ result: "NOOP", failure_class: null, level: "INFO" });
    expect(fields("FAILED_PERMANENT")).toMatchObject({
      result: "FAILED",
      failure_class: "PERMANENT_FAILURE",
      level: "ERROR",
    });
    expect(fields("FAILED_TEMPORARY")).toMatchObject({
      result: "FAILED",
      failure_class: "TEMPORARY_FAILURE",
      level: "ERROR",
    });
    expect(fields("FAILED_CONSISTENCY")).toMatchObject({
      result: "FAILED",
      failure_class: "CONSISTENCY_FAILURE",
      level: "ERROR",
    });
    expect(fields("UNKNOWN_RESULT")).toMatchObject({
      result: "PENDING",
      failure_class: "UNKNOWN_RESULT",
      level: "WARN",
    });
  });
});

describe("TC-TST-SEED-005-007 the completion event name is in the logger registry (SPEC-160 §16, OBS-LOG-003)", () => {
  it("TC-TST-SEED-005-007 EVENT_NAMES lists provision.initial_data_seed.completed once, in the three-segment form", () => {
    const name = "provision.initial_data_seed.completed";
    expect(
      (EVENT_NAMES as readonly string[]).filter((candidate) => candidate === name),
    ).toHaveLength(1);
    expect(name).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
  });

  it("TC-TST-SEED-005-007 the strict logger accepts the completion record with the command's common fields", () => {
    const lines: string[] = [];
    const logger = createLogger(
      {
        service: "RECOVERY",
        environment: "test",
        actor_type: "INFRASTRUCTURE_OPERATOR",
        actor_ref: "gha:example-repo:test",
      },
      (line) => void lines.push(line),
    );
    logger.log({
      event_name: "provision.initial_data_seed.completed",
      level: "INFO",
      result: "SUCCESS",
      failure_class: "SUCCESS",
      is_retry: false,
      operation_id: "PROVISION.INITIAL_DATA_SEED",
      operation_execution_id: "00000000-0000-4000-8000-000000000a02",
      duration_ms: 12,
      attempt_number: 1,
    });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      event_name: "provision.initial_data_seed.completed",
      service: "RECOVERY",
      operation_id: "PROVISION.INITIAL_DATA_SEED",
      actor_type: "INFRASTRUCTURE_OPERATOR",
      schema_version: 1,
    });
  });
});

describe("TC-TST-SEED-003-007 failure classification of a rolled-back attempt (plan v1.2 section 6, F-4, REL-DB-002)", () => {
  // Retryable states (40001, 40P01, 55P03) and an unknown COMMIT result are handled before this function.
  const PERMANENT_AUDIT = { failureClass: "PERMANENT_FAILURE", errorCode: "AUDIT_WRITE_FAILED" };
  const TEMPORARY_AUDIT = { failureClass: "TEMPORARY_FAILURE", errorCode: "AUDIT_WRITE_FAILED" };
  const CONSTRAINT = {
    failureClass: "PERMANENT_FAILURE",
    errorCode: "INITIAL_DATA_CONSTRAINT_REJECTED",
  };
  const UNEXPECTED = {
    failureClass: "TEMPORARY_FAILURE",
    errorCode: "UNEXPECTED_INTERNAL_ERROR",
  };
  const cases: ["statement" | "audit", string | undefined, object][] = [
    ["audit", "23514", PERMANENT_AUDIT],
    ["audit", "23505", PERMANENT_AUDIT],
    ["audit", "42501", PERMANENT_AUDIT],
    ["audit", "08006", TEMPORARY_AUDIT],
    ["audit", "57P01", TEMPORARY_AUDIT],
    // After a successful ROLLBACK, no SQLSTATE means the failure came from outside the database
    // (plan v1.2 section 6): permanent. Only connection-class states are temporary.
    ["audit", undefined, PERMANENT_AUDIT],
    ["statement", "23505", CONSTRAINT],
    ["statement", "23514", CONSTRAINT],
    ["statement", "23503", CONSTRAINT],
    ["statement", "23P01", CONSTRAINT],
    ["statement", "22P02", UNEXPECTED],
    ["statement", "22008", UNEXPECTED],
    ["statement", "22021", UNEXPECTED],
    ["statement", undefined, UNEXPECTED],
  ];
  for (const [stage, sqlstate, expected] of cases) {
    it(`TC-TST-SEED-003-007 ${stage} stage with ${sqlstate ?? "no SQLSTATE"} is ${JSON.stringify(expected)}`, () => {
      expect(classifySeedFailure(stage, sqlstate)).toEqual(expected);
    });
  }
});

describe("TC-TST-SEED-003-024 a key written twice in one object is rejected, not resolved to its last value (DB-SEED-003)", () => {
  /** `text` with `insert` placed before the first (or last) occurrence of `at`. */
  const insertBefore = (text: string, at: string, insert: string, last = false) => {
    const index = last ? text.lastIndexOf(at) : text.indexOf(at);
    expect(index).toBeGreaterThanOrEqual(0);
    return text.slice(0, index) + insert + text.slice(index);
  };
  /** JSON.parse alone keeps the last value: the duplicate would pass without its own check. */
  const lastValueAccepted = (raw: string) =>
    expect(parseInitialDataInput(JSON.stringify(JSON.parse(raw))).ok).toBe(true);

  it("TC-TST-SEED-003-024 (a) an Event carrying public_ref, overwritten by a later valid event key", () => {
    const base = buildInitialDataInput();
    const shadowed = JSON.stringify({
      ...base.event,
      public_ref: "00000000-0000-4000-8000-000000000001",
    });
    const raw = insertBefore(JSON.stringify(base), '"event":', `"event":${shadowed},`);
    lastValueAccepted(raw);
    expectRejected(raw, INVALID, [...sensitiveValues(base)]);
  });

  it("TC-TST-SEED-003-024 (b) unit_amount written twice in an Offering", () => {
    const base = buildInitialDataInput();
    const raw = insertBefore(JSON.stringify(base), '"unit_amount":', '"unit_amount":7,');
    lastValueAccepted(raw);
    expectRejected(raw, INVALID, [...sensitiveValues(base)]);
  });

  it("TC-TST-SEED-003-024 (c) the same key spelled with an escape (unit\\u005famount)", () => {
    const base = buildInitialDataInput();
    const raw = insertBefore(JSON.stringify(base), '"unit_amount":', '"unit\\u005famount":7,');
    expect(raw).toContain("\\u005f");
    lastValueAccepted(raw);
    expectRejected(raw, INVALID, [...sensitiveValues(base)]);
  });

  it("TC-TST-SEED-003-024 (d) a duplicate in the last Offering only, and a duplicate top-level entry_ticket_offerings", () => {
    const base = buildInitialDataInput();
    const text = JSON.stringify(base);
    const inLast = insertBefore(text, '"purchase_limit":', '"purchase_limit":2,', true);
    lastValueAccepted(inLast);
    expectRejected(inLast, INVALID, [...sensitiveValues(base)]);
    const offerings = JSON.stringify(base.entry_ticket_offerings);
    const topLevel = insertBefore(
      text,
      '"entry_ticket_offerings":',
      `"entry_ticket_offerings":${offerings},`,
    );
    lastValueAccepted(topLevel);
    expectRejected(topLevel, INVALID, [...sensitiveValues(base)]);
  });

  it("TC-TST-SEED-003-024 (e) the same key in different objects, and key-like text inside a value, are accepted", () => {
    const input = buildInitialDataInput({
      offeringCount: 3,
      event: { summary: '合成データ {"name":"x","name":"y"} \\" "unit_amount":1' },
    });
    expect(parseInitialDataInput(JSON.stringify(input)).ok).toBe(true);
  });
});

// ---- UCR-030-005 / UCR-030-006 (SPEC-100 DB-SEED-003, DB-SAL-003, DB-MNY-003, SPEC-030 BR-SAL-010 / BR-SAL-011) ------------

type SaleTarget = "offering" | "goods" | "karaoke";
const SALE_TARGETS: readonly SaleTarget[] = ["offering", "goods", "karaoke"];
const SMILE = "\u{1F600}";

/** An input that carries `patch` in the Offering, the Goods and the Sales Configuration (one object per kind). */
function withSaleRow(target: SaleTarget, patch: Record<string, unknown>): InitialDataInput {
  const marker = newMarker();
  const base = buildCompleteInitialDataInput({ marker });
  if (target === "offering") {
    base.entry_ticket_offerings[0] = { ...base.entry_ticket_offerings[0], ...patch };
  } else if (target === "goods") {
    base.goods = (base.goods ?? []).map((row, index) => (index === 0 ? { ...row, ...patch } : row));
  } else if (base.karaoke !== null) {
    base.karaoke.sales_configuration = { ...base.karaoke.sales_configuration, ...patch };
  }
  return base;
}

/** The stored name of the first row of `target` after a successful parse. */
function parsedName(target: SaleTarget, input: InitialDataInput): unknown {
  const result = parseInitialDataInput(JSON.stringify(input));
  if (!result.ok) return "REJECTED";
  if (target === "offering") return result.value.entry_ticket_offerings[0]?.name;
  if (target === "goods") return result.value.goods?.[0]?.name;
  return result.value.karaoke?.sales_configuration.name;
}

describe("TC-TST-SEED-003-029 an Offering, Goods and Karaoke Sales Configuration name is trimmed, then judged by BR-SAL-010, and the trimmed value is kept (DB-SEED-003, DB-SAL-003, UCR-030-005)", () => {
  const violations: [string, string][] = [
    ["an empty name", ""],
    ["a name of spaces only", "   "],
    ["a name of an ideographic space only", "\u3000"],
    ["201 code points", "あ".repeat(201)],
    ["201 four-byte characters", SMILE.repeat(201)],
    ["a control character inside (U+0001)", "Syn\u0001thetic"],
    ["a tab inside", "Syn\tthetic"],
    ["a newline inside", "Syn\nthetic"],
    ["DEL inside (U+007F)", "Syn\u007Fthetic"],
    ["a C1 character inside (U+0085)", "Syn\u0085thetic"],
    ["a C1 character at the start, which trim() does not remove (U+0085)", "\u0085Synthetic"],
    ["a C1 character at the end, which trim() does not remove (U+009F)", "Synthetic\u009F"],
    ["a lone surrogate (\\uD800)", "Synthetic\uD800"],
    ["a lone low surrogate (\\uDC00)", "\uDC00Synthetic"],
  ];

  for (const target of SALE_TARGETS) {
    for (const [label, name] of violations) {
      it(`TC-TST-SEED-003-029 ${target}: ${label} is rejected with an error code only, never repaired`, () => {
        const input = withSaleRow(target, { name });
        const result = parseInitialDataInput(JSON.stringify(input));
        expect(result).toEqual(INVALID);
        expect(Object.keys(result).sort()).toEqual(["errorCode", "ok"]);
        const text = JSON.stringify(result);
        for (const secret of sensitiveValues(input)) expect(text).not.toContain(secret);
      });
    }

    it(`TC-TST-SEED-003-029 ${target}: a name that is 200 code points (four-byte characters, 400 UTF-16 units) and a name with an inner space are accepted as they are`, () => {
      const edge = SMILE.repeat(200);
      expect(edge.length).toBe(400);
      expect(parsedName(target, withSaleRow(target, { name: edge }))).toBe(edge);
      expect(parsedName(target, withSaleRow(target, { name: "合成 入場券\u3000A" }))).toBe(
        "合成 入場券\u3000A",
      );
      expect(parsedName(target, withSaleRow(target, { name: "A" }))).toBe("A");
    });

    it(`TC-TST-SEED-003-029 ${target}: surrounding white space is removed (String.prototype.trim) and the trimmed value is the one returned, even when the untrimmed value is over 200 code points`, () => {
      expect(parsedName(target, withSaleRow(target, { name: "\t商品\n" }))).toBe("商品");
      expect(parsedName(target, withSaleRow(target, { name: " \u3000\u00A0商品\uFEFF " }))).toBe(
        "商品",
      );
      const padded = `  ${"あ".repeat(200)}  `;
      expect(padded.length).toBeGreaterThan(200);
      expect(parsedName(target, withSaleRow(target, { name: padded }))).toBe("あ".repeat(200));
    });
  }

  it("TC-TST-SEED-003-029 the Event name and the Exclusive Scope name are not under BR-SAL-010: leading and trailing white space is accepted and kept (DB-SEED-003)", () => {
    const marker = newMarker();
    const input = buildCompleteInitialDataInput({ marker });
    input.event = { ...input.event, name: `  ${marker} 合成データ イベント  ` };
    if (input.karaoke !== null)
      input.karaoke.exclusive_scopes = input.karaoke.exclusive_scopes.map((scope) => ({
        ...scope,
        name: ` ${marker} 合成データ 機材 `,
      }));
    const result = parseInitialDataInput(JSON.stringify(input));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.event.name).toBe(`  ${marker} 合成データ イベント  `);
    expect(result.value.karaoke?.exclusive_scopes[0]?.name).toBe(` ${marker} 合成データ 機材 `);
  });

  it("TC-TST-SEED-003-029 one invalid name among valid rows rejects the whole input (the second Offering, the second Goods)", () => {
    const marker = newMarker();
    const input = buildInitialDataInput({
      marker,
      offering: (index) => (index === 1 ? { name: " " } : {}),
    });
    expect(parseInitialDataInput(JSON.stringify(input))).toEqual(INVALID);
    const goods = buildInitialDataInput({
      marker,
      goods: [...buildGoodsInput({ marker }), { ...buildGoodsInput({ marker })[0], name: "" }],
    });
    expect(parseInitialDataInput(JSON.stringify(goods))).toEqual(INVALID);
  });
});

describe("TC-TST-SEED-003-030 unit_amount is 0 to 99,999,999 for an Offering, Goods and Karaoke Sales Configuration (DB-SEED-003, DB-MNY-003, UCR-030-006)", () => {
  for (const target of SALE_TARGETS) {
    it(`TC-TST-SEED-003-030 ${target}: 0 and 99,999,999 are accepted`, () => {
      for (const amount of [0, 1, 99_999_999]) {
        const result = parseInitialDataInput(
          JSON.stringify(withSaleRow(target, { unit_amount: amount })),
        );
        expect(result.ok, String(amount)).toBe(true);
      }
    });

    it(`TC-TST-SEED-003-030 ${target}: 100,000,000 and larger are rejected with an error code only, never cut to the limit`, () => {
      for (const amount of [100_000_000, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
        const input = withSaleRow(target, { unit_amount: amount });
        const result = parseInitialDataInput(JSON.stringify(input));
        expect(result, String(amount)).toEqual(INVALID);
        expect(Object.keys(result).sort()).toEqual(["errorCode", "ok"]);
        expect(JSON.stringify(result)).not.toContain(String(amount));
      }
    });
  }

  it("TC-TST-SEED-003-030 the limit does not touch the other integer columns: sales_capacity and purchase_limit keep their int4 range", () => {
    const input = buildInitialDataInput({
      offering: () => ({
        unit_amount: 99_999_999,
        sales_capacity: 2147483647,
        purchase_limit: 2147483647,
      }),
    });
    expect(parseInitialDataInput(JSON.stringify(input)).ok).toBe(true);
  });
});

// UCR-030-008 C1 (TC-TST-SEED-003-032, G1; SPEC-100 DB-SEED-003, SPEC-030 BR-EVT-006, SPEC-180 INF-SEED-005): the Event
// name of the input must hold no CR (U+000D) and no LF (U+000A). A violation rejects the whole input with an error code
// only and is never repaired; a name without them is kept exactly as given (the Event name is not trimmed). Written
// before the implementation: until the command checks the rule, a name with a line break is accepted.
describe("TC-TST-SEED-003-032 an Event name with CR or LF rejects the whole input; any other Event name is kept as given (DB-SEED-003, BR-EVT-006, UCR-030-008)", () => {
  for (const [label, build] of [
    [
      "the minimal input (Event and Offerings only)",
      (marker: string) => buildInitialDataInput({ marker }),
    ],
    ["the complete input", (marker: string) => buildCompleteInitialDataInput({ marker })],
  ] as const) {
    for (const [caseLabel, name] of lineBreakNames(`${newMarker()} 合成データ イベント`)) {
      it(`TC-TST-SEED-003-032 ${label}: ${caseLabel} is rejected with an error code only, never repaired`, () => {
        const input = build(newMarker());
        input.event = { ...input.event, name };
        const result = parseInitialDataInput(JSON.stringify(input));
        expect(result).toEqual(INVALID);
        expect(Object.keys(result).sort()).toEqual(["errorCode", "ok"]);
        const text = JSON.stringify(result);
        for (const secret of [...sensitiveValues(input), name.trim()])
          expect(text).not.toContain(secret);
      });
    }
  }

  for (const [label, name] of singleLineNames(`${newMarker()} 合成データ イベント`)) {
    it(`TC-TST-SEED-003-032 ${label} is accepted and returned exactly as given (not trimmed)`, () => {
      const input = buildInitialDataInput();
      input.event = { ...input.event, name };
      const result = parseInitialDataInput(JSON.stringify(input));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.event.name).toBe(name);
    });
  }

  it("TC-TST-SEED-003-032 a line break in another Event text (summary, venue_details) is still accepted: BR-EVT-006 is about the name only", () => {
    const input = buildInitialDataInput({
      event: { summary: "合成データ 概要\n二行目", venue_details: "合成データ\r\n会場" },
    });
    const result = parseInitialDataInput(JSON.stringify(input));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.event.summary).toBe("合成データ 概要\n二行目");
  });

  it("TC-TST-SEED-003-032 an empty Event name is still rejected (ck_events_name), as before", () => {
    const input = buildInitialDataInput({ event: { name: "" } });
    expect(parseInitialDataInput(JSON.stringify(input))).toEqual(INVALID);
  });
});

// PR-L2-6 plan v1.16 D-16 (TC-TST-SEED-003-034, G1; SPEC-100 DB-SEED-003 (a)(b), SPEC-030 BR-SAL-009, SPEC-180 INF-SEED-005,
// UCR-030-002): (a) the Offerings, Goods and Karaoke Sales Configuration of the input have one currency (a deferred `null` is
// left out); (b) is judged by a pure helper against the currencies the Event already has. Written before the implementation:
// until the command checks (a), a mixed input is accepted, and the two helpers do not exist. They are read through the
// namespace import so that this file type-checks before they do.
const salesCurrency = initialDataInput as unknown as {
  salesCurrencyOf(input: unknown): string;
  matchesExistingSalesCurrency(currency: string, existing: readonly string[]): boolean;
};

describe("TC-TST-SEED-003-034 the sales settings of one input have one currency, and a currency matches the existing ones only when they are none or that one (DB-SEED-003, BR-SAL-009, UCR-030-002)", () => {
  const complete = () => buildCompleteInitialDataInput({ goodsCount: 2 });
  const mixed: [string, () => InitialDataInput][] = [
    [
      "(1) two Offerings in JPY and USD",
      () => buildInitialDataInput({ offering: (index) => ({ currency: ["JPY", "USD"][index] }) }),
    ],
    [
      "(2) Offerings in JPY and Goods in USD",
      () => withSalesCurrency(complete(), { goods: "USD" }),
    ],
    [
      "(3) Offerings in JPY and the Karaoke Sales Configuration in USD",
      () => withSalesCurrency(complete(), { karaoke: "USD" }),
    ],
    [
      "(4) two Goods in JPY and USD (the Offerings in JPY)",
      () => {
        const input = complete();
        (input.goods?.[1] as Record<string, unknown>).currency = "USD";
        return input;
      },
    ],
    [
      "(5) goods: null, Offerings in JPY and the Karaoke Sales Configuration in USD",
      () => withSalesCurrency({ ...complete(), goods: null }, { karaoke: "USD" }),
    ],
  ];
  for (const [label, build] of mixed) {
    it(`TC-TST-SEED-003-034 ${label} is rejected with INITIAL_DATA_INPUT_INVALID only; neither a currency nor a name reaches the result`, () => {
      const input = build();
      expectRejected(JSON.stringify(input), INVALID, [...sensitiveValues(input), "JPY", "USD"]);
    });
  }

  const single: [string, string, () => InitialDataInput][] = [
    ["(6) the complete input in JPY", "JPY", complete],
    [
      "(7) the complete input in USD",
      "USD",
      () => withSalesCurrency(complete(), { offerings: "USD", goods: "USD", karaoke: "USD" }),
    ],
    [
      "(8) Offerings in USD with goods: null and karaoke: null",
      "USD",
      () => withSalesCurrency(buildInitialDataInput(), { offerings: "USD" }),
    ],
  ];
  for (const [label, currency, build] of single) {
    it(`TC-TST-SEED-003-034 ${label} is accepted and every currency is returned unchanged`, () => {
      const result = parseInitialDataInput(JSON.stringify(build()));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const rows = [
        ...result.value.entry_ticket_offerings,
        ...(result.value.goods ?? []),
        ...(result.value.karaoke ? [result.value.karaoke.sales_configuration] : []),
      ] as unknown as { currency: string }[];
      expect([...new Set(rows.map((row) => row.currency))]).toEqual([currency]);
    });
  }

  it("TC-TST-SEED-003-034 matchesExistingSalesCurrency is true with no existing currency or the same single one, and false with another one or a mixed state (whichever of the two is asked)", () => {
    const table: [string, string[], boolean][] = [
      ["JPY", [], true],
      ["JPY", ["JPY"], true],
      ["JPY", ["USD"], false],
      ["JPY", ["JPY", "USD"], false],
      ["USD", ["JPY", "USD"], false],
    ];
    for (const [currency, existing, expected] of table)
      expect(
        salesCurrency.matchesExistingSalesCurrency(currency, existing),
        `${currency} against [${existing.join(",")}]`,
      ).toBe(expected);
  });

  it("TC-TST-SEED-003-034 salesCurrencyOf returns the one currency of an accepted input", () => {
    for (const [, currency, build] of single.slice(0, 2)) {
      const result = parseInitialDataInput(JSON.stringify(build()));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(salesCurrency.salesCurrencyOf(result.value)).toBe(currency);
    }
  });
});
