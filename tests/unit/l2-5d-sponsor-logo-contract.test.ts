import * as contract from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

// PR-L2-5d-1 C1 (TC-API-006-201 and TC-API-006-206, G1): the query schema, the detail schema, the list response schema and the
// path reference schema of API-ADM-CNT-017 / 018 (GET /api/v1/admin/sponsor-logos and GET .../{logo_ref}, SPEC-110 §47.1,
// §48.3.13, §12, §9, §10, §55). Written before they exist (packages/api-contract has no sponsorLogo* schema), so every case
// fails until PR-L2-5d-1 C4. The schemas are read from the package namespace by name, so this file compiles before the
// exports exist; a missing export is a failure that names it. The mutation schemas (019..021) are PR-L2-5d-2 / 5d-3. Synthetic
// values only; no clock, network or database.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const querySchema = () => schemaOf("sponsorLogoListQuerySchema");
const detailSchema = () => schemaOf("adminSponsorLogoDetailSchema");
const listSchema = () => schemaOf("adminSponsorLogoListResponseSchema");
const refSchema = () => schemaOf("sponsorLogoRefParamSchema");

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const NEXT = "synthetic-cursor-token";

describe("TC-API-006-201 sponsorLogoListQuerySchema is the SPEC-110 §48.3.13 allowlist: state, limit and cursor only (API-ADM-READ-001, API-ADM-READ-003, API-QRY-001, API-QRY-002)", () => {
  it("TC-API-006-201 an empty query is { limit: 30 } and a string limit from 1 to 100 is coerced to the integer", () => {
    expect(querySchema().parse({})).toEqual({ limit: 30 });
    expect(querySchema().parse({ limit: "1" })).toEqual({ limit: 1 });
    expect(querySchema().parse({ limit: "100" })).toEqual({ limit: 100 });
    expect(querySchema().parse({ limit: "7", cursor: NEXT })).toEqual({ limit: 7, cursor: NEXT });
  });

  it("TC-API-006-201 a limit outside 1..100, a fraction or a non-number is refused", () => {
    for (const limit of ["0", "101", "-1", "1.5", "abc", "", "1e2x", "NaN"])
      expect(querySchema().safeParse({ limit }).success, `limit=${limit}`).toBe(false);
  });

  it("TC-API-006-201 an empty cursor and a cursor of 513 characters are refused, one of 512 is not a schema failure", () => {
    expect(querySchema().safeParse({ cursor: "" }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: "a".repeat(513) }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: "a".repeat(512) }).success).toBe(true);
  });

  it("TC-API-006-201 state is DRAFT, PUBLISHED or ARCHIVED and nothing else (no lower case, no list, no empty value)", () => {
    for (const state of ["DRAFT", "PUBLISHED", "ARCHIVED"])
      expect(querySchema().parse({ state }), state).toEqual({ limit: 30, state });
    for (const state of [
      "draft",
      "published",
      "Archived",
      "PENDING",
      "DELETED",
      "",
      "DRAFT,PUBLISHED",
      " DRAFT",
    ])
      expect(querySchema().safeParse({ state }).success, `state=${state}`).toBe(false);
  });

  it("TC-API-006-201 a repeated parameter is refused (the query parser hands an array): state, limit and cursor alike", () => {
    expect(querySchema().safeParse({ state: ["DRAFT", "PUBLISHED"] }).success).toBe(false);
    expect(querySchema().safeParse({ state: ["DRAFT"] }).success).toBe(false);
    expect(querySchema().safeParse({ limit: ["1", "2"] }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: ["a", "b"] }).success).toBe(false);
  });

  it("TC-API-006-201 any other key is refused: the sort, the offset, a column, the Event, a text search and a Publication timestamp are not parameters of the Operation (API-QRY-001, API-QRY-002, API-QRY-003)", () => {
    for (const key of [
      "sort",
      "order_by",
      "order",
      "offset",
      "page",
      "fields",
      "event_id",
      "event_ref",
      "id",
      "logo_ref",
      "q",
      "display_name",
      "image_url",
      "link_url",
      "sort_order",
      "published_at",
      "updated_at",
      "foo",
    ])
      expect(querySchema().safeParse({ [key]: "x" }).success, key).toBe(false);
  });
});

/** A detail of API-ADM-CNT-018 (SPEC-110 §47.1: nine keys, all required, a DRAFT that was never published). */
const detail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  logo_ref: ref(0xa01),
  display_name: "合成スポンサー A",
  image_url: "https://logos.example.com/sponsor-1.png",
  link_url: "https://www.example.com/sponsor-1",
  sort_order: 10,
  state: "DRAFT",
  published_at: null,
  created_at: "2026-12-01T00:00:01.123Z",
  updated_at: "2026-12-02T00:00:01.456Z",
  ...overrides,
});
const publishedDetail = (overrides: Record<string, unknown> = {}) =>
  detail({ state: "PUBLISHED", published_at: "2026-12-03T00:00:01.789Z", ...overrides });
const page = (items: unknown[], next: string | null = null, more = next !== null) => ({
  items,
  page: { next_cursor: next, has_more: more },
});
const parsesDetail = (value: unknown) => detailSchema().safeParse(value).success;
const parsesList = (value: unknown) => listSchema().safeParse(value).success;

describe("TC-API-006-206 the detail and the list response schemas are the strict nine-key Sponsor Logo of SPEC-110 §47.1 (API-ADM-CNT-017, API-ADM-CNT-018, API-ADM-READ-002, §8, §10, §55)", () => {
  it("TC-API-006-206 a DRAFT never published, a PUBLISHED, an ARCHIVED one and a Logo with no link are details; the list is the standard envelope of the same item", () => {
    expect(parsesDetail(detail())).toBe(true);
    expect(parsesDetail(publishedDetail())).toBe(true);
    expect(parsesDetail(publishedDetail({ state: "ARCHIVED" }))).toBe(true);
    // A DRAFT that was published once and brought back (UNPUBLISH, RESTORE_DRAFT) keeps its published_at (plan G-d-9).
    expect(parsesDetail(detail({ published_at: "2026-12-03T00:00:01.789Z" }))).toBe(true);
    expect(parsesDetail(detail({ link_url: null }))).toBe(true);
    expect(
      parsesList(page([detail(), publishedDetail(), publishedDetail({ state: "ARCHIVED" })])),
    ).toBe(true);
    expect(parsesList(page([]))).toBe(true);
    expect(parsesList(page([detail()], NEXT))).toBe(true);
  });

  it("TC-API-006-206 the item is exactly nine keys and any other key is refused: an Internal ID, the Event, a counter and a Role are not part of the detail (SPEC-110 §8, §55)", () => {
    expect(Object.keys(detail()).sort()).toEqual([
      "created_at",
      "display_name",
      "image_url",
      "link_url",
      "logo_ref",
      "published_at",
      "sort_order",
      "state",
      "updated_at",
    ]);
    for (const extra of [
      { id: "1" },
      { event_id: "1" },
      { event_ref: ref(0xe01) },
      { public_ref: ref(0xa01) },
      { internal_id: 1 },
      { version: 1 },
      { created_by: ref(0x900) },
      { audit: {} },
      { thumbnail_url: "https://logos.example.com/t.png" },
    ])
      expect(parsesDetail(detail(extra)), JSON.stringify(Object.keys(extra))).toBe(false);
    expect(parsesList({ ...page([detail()]), extra: 1 })).toBe(false);
    expect(
      parsesList({ items: [detail()], page: { next_cursor: null, has_more: false, total: 1 } }),
    ).toBe(false);
    expect(parsesList({ items: [detail()] })).toBe(false);
  });

  it("TC-API-006-206 each of the nine keys is required (an absent key is not a null, a nullable key must be present as null): published_at and link_url may be null, nothing else may", () => {
    for (const key of Object.keys(detail())) {
      const item = detail();
      delete item[key];
      expect(parsesDetail(item), `${key} missing`).toBe(false);
    }
    expect(parsesDetail(detail({ published_at: null }))).toBe(true);
    expect(parsesDetail(detail({ link_url: null }))).toBe(true);
    for (const key of [
      "logo_ref",
      "display_name",
      "image_url",
      "sort_order",
      "state",
      "created_at",
      "updated_at",
    ])
      expect(parsesDetail(detail({ [key]: null })), `${key} null`).toBe(false);
  });

  it("TC-API-006-206 logo_ref is a lower-case canonical UUID: an upper-case, nil, max, plain-hex or non-UUID value, a number and a null are refused", () => {
    for (const value of [
      ref(0xa0b).toUpperCase(),
      NIL_UUID,
      MAX_UUID,
      "synthetic",
      ref(0xa01).replaceAll("-", ""),
      "",
      null,
      42,
    ])
      expect(parsesDetail(detail({ logo_ref: value })), `logo_ref=${String(value)}`).toBe(false);
  });

  it("TC-API-006-206 state is the Publication State enum: a lower-case value, a command word and a null are refused", () => {
    for (const state of ["draft", "PUBLISH", "RESTORE_DRAFT", "ACTIVE", "DELETED", "", null])
      expect(parsesDetail(detail({ state })), `state=${String(state)}`).toBe(false);
  });

  it("TC-API-006-206 created_at, updated_at and published_at are SPEC-110 §10 instants (UTC, milliseconds, `Z`): whole seconds, microseconds, an offset, a date alone, a number are refused (published_at null stays valid)", () => {
    for (const value of [
      "2026-12-01T01:02:03Z",
      "2026-12-01T01:02:03.456789Z",
      "2026-12-01T10:02:03.456+09:00",
      "2026-12-01",
      1796083323456,
      "",
    ]) {
      for (const key of ["created_at", "updated_at", "published_at"])
        expect(parsesDetail(detail({ [key]: value })), `${key}=${String(value)}`).toBe(false);
    }
  });

  it("TC-API-006-206 sort_order is an integer from 0 to 2147483647: a negative, 2147483648, a fraction, a string and a null are refused; 0 and the maximum are details", () => {
    expect(parsesDetail(detail({ sort_order: 0 }))).toBe(true);
    expect(parsesDetail(detail({ sort_order: 2147483647 }))).toBe(true);
    for (const value of [-1, 2147483648, 1.5, "10", null, Number.NaN])
      expect(parsesDetail(detail({ sort_order: value })), `sort_order=${String(value)}`).toBe(
        false,
      );
  });

  it("TC-API-006-206 (v1.4) the URLs are judged by the SEC-WEB-026 shape and not by length or origin: an http image, a link with a query or a fragment, userinfo, port 8443, an IP literal, localhost, *.local, a control character and an empty string are refused; an origin outside the allowlist, :443, a 2049 code point https URL and link_url null are accepted (API-ADM-READ-004 1)", () => {
    const refusedUrls = [
      "http://legacy.example.com/old.png",
      "https://www.example.com/a?utm=1",
      "https://www.example.com/a#frag",
      "https://user:pass@logos.example.com/a.png",
      "https://logos.example.com:8443/a.png",
      "https://192.0.2.1/a.png",
      "https://[2001:db8::1]/a.png",
      "https://localhost/a.png",
      "https://printer.local/a.png",
      "https://logos.example.com/a\u0009.png",
      "",
    ];
    for (const key of ["image_url", "link_url"]) {
      for (const value of refusedUrls)
        expect(parsesDetail(detail({ [key]: value })), `${key}=${JSON.stringify(value)}`).toBe(
          false,
        );
      expect(parsesDetail(detail({ [key]: 5 })), `${key} number`).toBe(false);
      // Neither the origin (not an allowlist check) nor the length (not a write rule) is judged on a read.
      expect(parsesDetail(detail({ [key]: "https://other.example.com/a.png" })), key).toBe(true);
      expect(parsesDetail(detail({ [key]: "https://logos.example.com:443/a.png" })), key).toBe(
        true,
      );
      const long = `https://logos.example.com/${"a".repeat(2030)}`;
      expect(long.length).toBeGreaterThan(2048);
      expect(parsesDetail(detail({ [key]: long })), `${key} 2049+`).toBe(true);
    }
    expect(parsesDetail(detail({ link_url: null }))).toBe(true);
    expect(parsesDetail(detail({ image_url: null }))).toBe(false);
    expect(
      parsesList(page([detail(), detail({ image_url: "http://legacy.example.com/old.png" })])),
    ).toBe(false);
  });

  it("TC-API-006-206 (v1.6) spaces around a URL are a write rule (String.prototype.trim), not a read rule: a space, a no-break space, an ideographic space or a BOM before or after an otherwise valid URL is accepted; a control character there (a tab, a line break), a space inside the URL, a URL of spaces only and spaces around a URL that is itself refused are not (API-ADM-READ-004 1)", () => {
    const accepted = [
      "https://logos.example.com/a.png ",
      " https://logos.example.com/a.png",
      "  https://logos.example.com/a.png  ",
      "\u00a0https://logos.example.com/a.png\u3000",
      "\ufeffhttps://logos.example.com/a.png",
    ];
    const refused = [
      "https://logos.example.com/a.png\u0009",
      "\u000ahttps://logos.example.com/a.png",
      "https://logos.example.com/a.png\u000d\u000a",
      "\u000bhttps://logos.example.com/a.png",
      "https://logos.example.com/a b.png",
      "   ",
      " http://legacy.example.com/old.png ",
      " https://www.example.com/a?utm=1",
      "https://192.0.2.1/a.png ",
    ];
    for (const key of ["image_url", "link_url"]) {
      for (const value of accepted) {
        const parsed = detailSchema().safeParse(detail({ [key]: value }));
        expect(parsed.success, `${key}=${JSON.stringify(value)}`).toBe(true);
        // Returned as stored: the schema does not trim.
        expect((parsed.data as Record<string, unknown>)[key]).toBe(value);
      }
      for (const value of refused)
        expect(parsesDetail(detail({ [key]: value })), `${key}=${JSON.stringify(value)}`).toBe(
          false,
        );
    }
    expect(parsesList(page([detail({ image_url: "https://logos.example.com/a.png " })]))).toBe(
      true,
    );
  });

  it("TC-API-006-206 (v1.4) a PUBLISHED Logo has a published_at; a DRAFT and an ARCHIVED one may have null (API-ADM-READ-004 1)", () => {
    expect(parsesDetail(detail({ state: "PUBLISHED", published_at: null }))).toBe(false);
    expect(parsesDetail(detail({ state: "DRAFT", published_at: null }))).toBe(true);
    expect(parsesDetail(detail({ state: "ARCHIVED", published_at: null }))).toBe(true);
    expect(parsesDetail(publishedDetail())).toBe(true);
    expect(parsesList(page([detail({ state: "PUBLISHED", published_at: null })]))).toBe(false);
  });

  it("TC-API-006-206 (v1.4) an out-of-range time marker is refused in created_at, updated_at and published_at (API-ADM-READ-004 1)", () => {
    for (const key of ["created_at", "updated_at", "published_at"])
      expect(parsesDetail(publishedDetail({ [key]: "out-of-range" })), key).toBe(false);
  });

  it("TC-API-006-206 (v1.6) a time of year 0000 is refused in created_at, updated_at and published_at (detail and list item), while year 0001 and year 9999 are details: a time is of years 0001-9999 (API-ADM-READ-004 1)", () => {
    for (const key of ["created_at", "updated_at", "published_at"]) {
      for (const value of ["0000-01-01T00:00:00.000Z", "0000-12-31T23:59:59.999Z"]) {
        expect(parsesDetail(publishedDetail({ [key]: value })), `${key}=${value}`).toBe(false);
        expect(parsesList(page([publishedDetail({ [key]: value })])), `${key}=${value}`).toBe(
          false,
        );
      }
      for (const value of ["0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"])
        expect(parsesDetail(publishedDetail({ [key]: value })), `${key}=${value}`).toBe(true);
    }
    expect(parsesDetail(detail({ published_at: null }))).toBe(true);
  });

  it("TC-API-006-206 (v1.4) write rules are not read rules: a 201 code point display_name, one with a Cc character and one with surrounding spaces are accepted", () => {
    expect(parsesDetail(detail({ display_name: "a".repeat(201) }))).toBe(true);
    expect(parsesDetail(detail({ display_name: "合成\u0009スポンサー" }))).toBe(true);
    expect(parsesDetail(detail({ display_name: "  合成スポンサー A  " }))).toBe(true);
  });

  it("TC-API-006-206 (v1.4) the nil and the max UUID are not a logo_ref in a detail or in a list item (API-ADM-READ-004 1, SPEC-110 §9)", () => {
    for (const value of [NIL_UUID, MAX_UUID]) {
      expect(parsesDetail(detail({ logo_ref: value })), value).toBe(false);
      expect(parsesList(page([detail({ logo_ref: value })])), value).toBe(false);
    }
  });

  it("TC-API-006-206 display_name is text (a number, a null and an array are refused)", () => {
    for (const value of [1, null, ["x"], {}])
      expect(parsesDetail(detail({ display_name: value }))).toBe(false);
  });

  it("TC-API-006-206 has_more must equal next_cursor !== null, an empty next_cursor is refused and so are 101 items", () => {
    expect(parsesList(page([detail()], NEXT, false))).toBe(false);
    expect(parsesList(page([detail()], null, true))).toBe(false);
    expect(parsesList(page([detail()], ""))).toBe(false);
    expect(parsesList(page(Array.from({ length: 101 }, () => detail())))).toBe(false);
    expect(parsesList(page(Array.from({ length: 100 }, () => detail())))).toBe(true);
  });

  it("TC-API-006-206 sponsorLogoRefParamSchema is the Public Reference of a path: a UUID of any letter case is normalised to lower case; the nil and max UUID, plain hex, a space and anything else are refused", () => {
    expect(refSchema().parse(ref(0xa0b))).toBe(ref(0xa0b));
    expect(refSchema().parse(ref(0xa0b).toUpperCase())).toBe(ref(0xa0b));
    for (const value of [
      NIL_UUID,
      MAX_UUID,
      ref(0xa01).replaceAll("-", ""),
      ` ${ref(0xa01)}`,
      `${ref(0xa01)} `,
      "synthetic",
      "",
      "..",
    ])
      expect(refSchema().safeParse(value).success, `ref=${value}`).toBe(false);
  });

  it("TC-API-006-206 the package exports the Browser RPC builder of the two reads (DEV-API-002)", () => {
    expect(typeof exported.createAdminSponsorLogosRpc).toBe("function");
  });
});

// ---- PR-L2-5d-2 C1 (TC-API-006-202 / 203 / 204, G1): the body schemas of API-ADM-CNT-019 / 020 (SPEC-110 §47.1 "Input",
// UCR-110-032). Written before they exist, so each case fails until PR-L2-5d-2 C4.

const createSchema = () => schemaOf("sponsorLogoCreateRequestSchema");
const updateSchema = () => schemaOf("sponsorLogoUpdateRequestSchema");
const INSTANT = "2026-12-02T00:00:01.456Z";
const createRequest = (overrides: Record<string, unknown> = {}) => ({
  display_name: "合成スポンサー A",
  image_url: "https://logos.example.com/sponsor-1.png",
  ...overrides,
});
const updateRequest = (overrides: Record<string, unknown> = {}) => ({
  expected_updated_at: INSTANT,
  ...overrides,
});
const creates = (value: unknown) => createSchema().safeParse(value).success;
const updates = (value: unknown) => updateSchema().safeParse(value).success;
/** The two body schemas with one field set: the rule of a field is the same in both. */
const bodiesWith = (field: "display_name" | "image_url" | "link_url", value: unknown) =>
  [
    ["create", createSchema(), createRequest({ [field]: value })],
    ["update", updateSchema(), updateRequest({ [field]: value })],
  ] as const;
const acceptsAs = (
  field: "display_name" | "image_url" | "link_url",
  value: string,
  output: string,
) => {
  for (const [name, schema, body] of bodiesWith(field, value)) {
    const parsed = schema.safeParse(body);
    expect(parsed.success, `${name} ${field}=${JSON.stringify(value.slice(0, 60))}`).toBe(true);
    expect((parsed.data as Record<string, unknown>)[field], `${name} ${field}`).toBe(output);
  }
};
const refuses = (field: "display_name" | "image_url" | "link_url", value: unknown) => {
  for (const [name, schema, body] of bodiesWith(field, value))
    expect(
      schema.safeParse(body).success,
      `${name} ${field}=${String(JSON.stringify(value)).slice(0, 80)}`,
    ).toBe(false);
};
/** The surrounding spaces String.prototype.trim removes that the cases use. */
const SPACES = [" ", "\u3000", "\u0009", "\u000a", "\ufeff"];

describe("TC-API-006-202 the create and PATCH bodies are strict objects of the edit fields of SPEC-110 §47.1 (API-ADM-CNT-019, API-ADM-CNT-020, TST-API-002)", () => {
  it("TC-API-006-202 create: display_name and image_url are required; link_url is omitted, null or a URL; an omitted field gets no default (no key in the parsed value)", () => {
    expect(createSchema().parse(createRequest())).toStrictEqual(createRequest());
    expect(createSchema().parse(createRequest({ link_url: null }))).toStrictEqual(
      createRequest({ link_url: null }),
    );
    const full = createRequest({ link_url: "https://www.example.com/a", sort_order: 7 });
    expect(createSchema().parse(full)).toStrictEqual(full);
    expect(creates({ display_name: "合成スポンサー A" })).toBe(false);
    expect(creates({ image_url: "https://logos.example.com/a.png" })).toBe(false);
    expect(creates({})).toBe(false);
  });

  it("TC-API-006-202 sort_order is an integer from 0 to 2147483647 in both bodies; -1, 2147483648, a fraction, a string and null are refused", () => {
    for (const value of [0, 2147483647]) {
      expect(creates(createRequest({ sort_order: value })), String(value)).toBe(true);
      expect(updates(updateRequest({ sort_order: value })), String(value)).toBe(true);
    }
    for (const value of [-1, 2147483648, 1.5, "1", null]) {
      expect(creates(createRequest({ sort_order: value })), String(value)).toBe(false);
      expect(updates(updateRequest({ sort_order: value })), String(value)).toBe(false);
    }
  });

  it("TC-API-006-202 create refuses the state, the Event, identifiers, timestamps, expected_updated_at and any unknown key", () => {
    for (const key of [
      "state",
      "event_id",
      "id",
      "logo_ref",
      "published_at",
      "created_at",
      "updated_at",
      "expected_updated_at",
      "foo",
    ])
      expect(creates(createRequest({ [key]: INSTANT })), key).toBe(false);
  });

  it("TC-API-006-202 PATCH needs expected_updated_at and at least one edit field; link_url alone accepts null", () => {
    expect(updates({})).toBe(false);
    expect(updates(updateRequest())).toBe(false);
    expect(updates({ display_name: "合成スポンサー A" })).toBe(false);
    expect(updateSchema().parse(updateRequest({ link_url: null }))).toStrictEqual(
      updateRequest({ link_url: null }),
    );
    expect(updateSchema().parse(updateRequest({ sort_order: 0 }))).toStrictEqual(
      updateRequest({ sort_order: 0 }),
    );
    for (const field of ["display_name", "image_url", "sort_order"])
      expect(updates(updateRequest({ [field]: null })), field).toBe(false);
  });

  it("TC-API-006-202 PATCH refuses the state, published_at, the Event, identifiers and any unknown key: a Publication State is not changed by PATCH", () => {
    for (const key of ["state", "published_at", "event_id", "id", "logo_ref", "created_at", "foo"])
      expect(updates(updateRequest({ sort_order: 1, [key]: "PUBLISHED" })), key).toBe(false);
  });

  it("TC-API-006-202 expected_updated_at is the SPEC-110 §10 canonical instant of a real date; year 0000 is accepted here (the database answers 409)", () => {
    for (const value of [
      "2026-12-02T00:00:01.456+09:00",
      "2026-12-02T00:00:01.456000Z",
      "2026-12-02T00:00:01Z",
      "2026-12-02T00:00:01.456",
      "2026-12-02",
      "2026-02-30T00:00:00.000Z",
      "",
      null,
      1,
    ])
      expect(updates({ sort_order: 1, expected_updated_at: value }), String(value)).toBe(false);
    for (const value of ["0000-01-01T00:00:00.000Z", INSTANT])
      expect(updates({ sort_order: 1, expected_updated_at: value }), value).toBe(true);
  });
});

describe("TC-API-006-203 display_name is trimmed, then 1 to 200 well formed code points with no Cc, never repaired, in both bodies (API-ADM-CNT-019, API-ADM-CNT-020, SPEC-110 §47.1, DB-SAL-002)", () => {
  it("TC-API-006-203 surrounding spaces (U+0020, U+3000, U+0009, U+000A, U+FEFF) are removed and the trimmed value is the output", () => {
    for (const space of SPACES)
      acceptsAs("display_name", `${space}${space}合成スポンサー A${space}`, "合成スポンサー A");
  });

  it("TC-API-006-203 an empty value and a value of spaces only are refused", () => {
    for (const value of ["", " ", "\u3000\u3000", "\u0009\u000a\ufeff"])
      refuses("display_name", value);
  });

  it("TC-API-006-203 1 and 200 code points (a surrogate pair and a combining mark counted as code points) are accepted, 201 is refused; the length is that of the trimmed value", () => {
    for (const value of ["a", "a".repeat(200), "𠮷".repeat(200), "e\u0301".repeat(100)])
      acceptsAs("display_name", value, value);
    acceptsAs("display_name", `  ${"a".repeat(200)}\u3000`, "a".repeat(200));
    for (const value of ["a".repeat(201), "𠮷".repeat(201), `${"e\u0301".repeat(100)}e`])
      refuses("display_name", value);
  });

  it("TC-API-006-203 a control character inside the value is refused (U+0000, U+0009, U+000A, U+007F, U+0085, U+009F)", () => {
    for (const control of ["\u0000", "\u0009", "\u000a", "\u007f", "\u0085", "\u009f"])
      refuses("display_name", `合成${control}スポンサー`);
  });

  it("TC-API-006-203 a lone surrogate is refused, not replaced", () => {
    for (const value of ["a\ud800", "\udc00a", "a\udc00\ud800b"]) refuses("display_name", value);
  });

  it("TC-API-006-203 no Unicode normalisation: an NFD value stays as sent", () => {
    const decomposed = "カ\u3099ク";
    expect(decomposed.normalize("NFC")).not.toBe(decomposed);
    acceptsAs("display_name", decomposed, decomposed);
  });

  it("TC-API-006-203 a number, an array and an object are not names", () => {
    for (const value of [1, ["a"], {}]) refuses("display_name", value);
  });
});

/** An https URL of exactly `length` code points on an allowed-looking host. */
const urlOfLength = (length: number): string => {
  const prefix = "https://logos.example.com/";
  return `${prefix}${"a".repeat(length - prefix.length)}`;
};

describe("TC-API-006-204 image_url and link_url are trimmed, then 1 to 2048 code points of the SEC-WEB-026 shape, in both bodies (SEC-WEB-026, SEC-WEB-016, DB-SAL-002, SPEC-110 §47.1)", () => {
  it("TC-API-006-204 surrounding spaces are removed and the trimmed URL is the output", () => {
    const value = "https://logos.example.com/a.png";
    for (const field of ["image_url", "link_url"] as const)
      for (const space of SPACES) acceptsAs(field, `${space}${value}${space}${space}`, value);
  });

  it("TC-API-006-204 an empty value and a value of spaces only are refused; a link_url of spaces is not turned into null", () => {
    for (const field of ["image_url", "link_url"] as const)
      for (const value of ["", " ", "\u3000"]) refuses(field, value);
  });

  it("TC-API-006-204 2048 code points after trimming are accepted (also with spaces around it) and 2049 are refused", () => {
    for (const field of ["image_url", "link_url"] as const) {
      const longest = urlOfLength(2048);
      acceptsAs(field, longest, longest);
      acceptsAs(field, ` ${longest} `, longest);
      refuses(field, urlOfLength(2049));
    }
  });

  it("TC-API-006-204 a URL that is not an absolute https URL of the SEC-WEB-026 shape is refused; :443 is accepted", () => {
    for (const value of [
      "http://logos.example.com/a.png",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "/a.png",
      "a.png",
      "//logos.example.com/a.png",
      "https://u:p@logos.example.com/a.png",
      "https://@logos.example.com/a.png",
      "https://logos.example.com:8443/a.png",
      "https://logos.example.com/a.png?x=1",
      "https://logos.example.com/a.png?",
      "https://logos.example.com/a.png#x",
      "https://logos.example.com/a.png#",
      "https://192.0.2.1/a.png",
      "https://[2001:db8::1]/a.png",
      "https://127.0.0.1/a.png",
      "https://0x7f.1/a.png",
      "https://2130706433/a.png",
      "https://localhost/a.png",
      "https://a.localhost/a.png",
      "https://printer.local/a.png",
      "https://logos.example.com/a\u0000b.png",
      "https://logos.example.com/a\u0009b.png",
      "https://logos.example.com/a b.png",
      "https://logos.example.com\\a.png",
      "https://logos.example.com/a\ud800.png",
    ])
      for (const field of ["image_url", "link_url"] as const) refuses(field, value);
    for (const field of ["image_url", "link_url"] as const)
      acceptsAs(
        field,
        "https://logos.example.com:443/a.png",
        "https://logos.example.com:443/a.png",
      );
  });

  it("TC-API-006-204 the allowed origin is not judged by the schema (that is the 422 of the Operation), and image_url is never null", () => {
    acceptsAs("image_url", "https://other.example.com/a.png", "https://other.example.com/a.png");
    refuses("image_url", null);
    for (const value of [1, ["https://logos.example.com/a.png"], {}]) {
      refuses("image_url", value);
      refuses("link_url", value);
    }
  });
});

// ---- PR-L2-5d-3 C1 (TC-API-006-202, the publication body of API-ADM-CNT-021, SPEC-110 §47.1 "Input"). Fails until C4.

describe("TC-API-006-202 the publication body is a strict object of action and expected_updated_at (API-ADM-CNT-021, SPEC-110 §47.1, SPEC-110 §10, TST-API-002)", () => {
  const publicationSchema = () => schemaOf("sponsorLogoPublicationRequestSchema");
  const publication = (overrides: Record<string, unknown> = {}) => ({
    action: "PUBLISH",
    expected_updated_at: INSTANT,
    ...overrides,
  });
  const parses = (value: unknown) => publicationSchema().safeParse(value).success;

  it("TC-API-006-202 publication: each of PUBLISH, UNPUBLISH, ARCHIVE and RESTORE_DRAFT is accepted and the parsed value is the body as sent", () => {
    for (const action of ["PUBLISH", "UNPUBLISH", "ARCHIVE", "RESTORE_DRAFT"])
      expect(publicationSchema().parse(publication({ action })), action).toStrictEqual(
        publication({ action }),
      );
  });

  it("TC-API-006-202 publication: another action (lower case, a state name, an empty, null or numeric one, a list) is refused, and so is a missing action or expected_updated_at", () => {
    for (const action of [
      "publish",
      "Archive",
      "PUBLISHED",
      "DRAFT",
      "DELETE",
      "",
      " PUBLISH",
      null,
      1,
      ["PUBLISH"],
    ])
      expect(parses(publication({ action })), String(action)).toBe(false);
    expect(parses({ expected_updated_at: INSTANT })).toBe(false);
    expect(parses({ action: "PUBLISH" })).toBe(false);
    expect(parses({})).toBe(false);
    for (const value of [null, [], "PUBLISH", 1]) expect(parses(value), String(value)).toBe(false);
  });

  it("TC-API-006-202 publication: the state, published_at, an edit field, an identifier and any unknown key are refused", () => {
    for (const key of [
      "state",
      "published_at",
      "display_name",
      "image_url",
      "link_url",
      "sort_order",
      "event_id",
      "id",
      "logo_ref",
      "foo",
    ])
      expect(parses(publication({ [key]: "PUBLISHED" })), key).toBe(false);
  });

  it("TC-API-006-202 publication: expected_updated_at is the canonical instant of a real date; year 0000 is accepted here (the database answers 409)", () => {
    for (const value of [
      "2026-12-02T00:00:01.456+09:00",
      "2026-12-02T00:00:01.456000Z",
      "2026-12-02T00:00:01Z",
      "2026-02-30T00:00:00.000Z",
      "",
      null,
      1,
    ])
      expect(parses(publication({ expected_updated_at: value })), String(value)).toBe(false);
    for (const value of ["0000-01-01T00:00:00.000Z", INSTANT])
      expect(parses(publication({ expected_updated_at: value })), value).toBe(true);
  });
});
