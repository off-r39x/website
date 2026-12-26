import * as contract from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineListCursor } from "../../apps/api/src/api/pagination.ts";
import { errorOf } from "../harness/api/owner-order-detail.ts";
import {
  ADMIN_PROFILE_REF,
  assignmentRow,
  bearer,
  createRecordingRoleAssignmentStore,
  issueRoleCursor,
  LIST_KEY,
  MICRO_UTC,
  openRoleCursor,
  type RoleAssignmentFilterLike,
  type RoleAssignmentRigOptions,
  type RoleAssignmentRowLike,
  ref,
  roleAssignmentRig,
  rolePrincipal,
  SUMMARY_KEYS,
  sortKeyOf,
  summaryData,
  threeAssignments,
} from "../harness/api/role-assignment-rig.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L2-4a C1 (TC-API-ADM-ROL-001-001 .. 003, 007, 008, G4): HTTP contract of API-ADM-ROL-001
// (GET /api/v1/admin/role-assignments, SPEC-110 §48, §48.3.7, §12, §24, §24.1, §51, §56.1, UCR-110-024) on createApp with a
// stub Principal source, a recording Role Assignment store (list) and the in-memory rate limit. Written before the route
// exists, so each case fails until PR-L2-4a C4 (the path is not an Operation, the store dependency and the schemas are not
// there). Every refusal also asserts the store was not read (TST-GEN-002). The Principal is a verified Administrator
// (Capability role_assignment.manage); the refusals of the other Principals are TC-AR-ROLE-006-001. The app's list cursor key
// is the synthetic fill-13 version-1 key unless a case says otherwise (INF-SEC-007). Synthetic data only.

const exported = contract as unknown as Record<string, unknown>;
const responseSchema = (): z.ZodType => {
  const schema = exported.roleAssignmentListResponseSchema;
  if (schema === undefined)
    throw new Error("@off-r39x/api-contract does not export roleAssignmentListResponseSchema yet");
  return schema as z.ZodType;
};

const rigWithRows = (rows: RoleAssignmentRowLike[], options: RoleAssignmentRigOptions = {}) =>
  roleAssignmentRig({ store: createRecordingRoleAssignmentStore(rows), ...options });
const withMeta = (res: Response, data: unknown) => ({
  data,
  meta: { request_id: res.headers.get("X-Request-Id") },
});
const idsOf = (body: { data: { items: { role_assignment_ref: string }[] } }) =>
  body.data.items.map((item) => item.role_assignment_ref);
const selfRead = (burst: number, sustained: number, ip = 240) => ({
  self_read: {
    burst_limit: burst,
    sustained_limit: sustained,
    additional: { "self_read.ip": { limit: ip, window_seconds: 60 } },
  },
});

/** Rows of different Roles, States and granters: a bootstrap Administrator, an ACTIVE Staff, a REVOKED Staff. */
const mixedRows = (): RoleAssignmentRowLike[] => [
  assignmentRow(1, {
    role: "ADMINISTRATOR",
    grantedByProfileRef: null,
    targetProfileRef: ADMIN_PROFILE_REF,
  }),
  assignmentRow(2, { role: "STAFF", state: "ACTIVE" }),
  assignmentRow(3, {
    role: "STAFF",
    state: "REVOKED",
    revokedAt: "2026-12-04T00:00:03.000Z",
    revokedByProfileRef: ref(0x901),
  }),
];

describe("TC-API-ADM-ROL-001-001 success: the SPEC-110 §48 page of Role Assignments for an active Administrator (API-ADM-ROL-001, API-QRY-004, UCR-110-024)", () => {
  it("TC-API-ADM-ROL-001-001 returns { data: { items, page }, meta: { request_id } } newest first with Cache-Control no-store, reads the store once with an empty filter, limit 30 and no position, and the body passes roleAssignmentListResponseSchema", async () => {
    const r = rigWithRows(threeAssignments());
    const res = await r.listRoles();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual(
      withMeta(res, {
        items: [3, 2, 1].map((n) => summaryData(assignmentRow(n))),
        page: { next_cursor: null, has_more: false },
      }),
    );
    expect(responseSchema().safeParse(body.data).success).toBe(true);
    expect(r.roles.listCalls).toEqual([{ filter: {}, page: { after: undefined, limit: 30 } }]);
  });

  it("TC-API-ADM-ROL-001-001 (b) every item is exactly the eight keys of the summary: a bootstrap row has granted_by_profile_ref null, an ACTIVE row has revoked_at and revoked_by_profile_ref null, a REVOKED row has both set and the granter and the revoker are not swapped", async () => {
    const rows = mixedRows();
    const r = rigWithRows(rows);
    const res = await r.listRoles();
    expect(res.status).toBe(200);
    const items = (await res.json()).data.items as Record<string, unknown>[];
    expect(items).toHaveLength(3);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(SUMMARY_KEYS);
    const [revoked, active, bootstrap] = items;
    expect(bootstrap).toMatchObject({
      role: "ADMINISTRATOR",
      state: "ACTIVE",
      granted_by_profile_ref: null,
      revoked_at: null,
      revoked_by_profile_ref: null,
      target_profile_ref: ADMIN_PROFILE_REF,
    });
    expect(active).toMatchObject({
      role: "STAFF",
      state: "ACTIVE",
      granted_by_profile_ref: ref(0x900),
      revoked_at: null,
      revoked_by_profile_ref: null,
    });
    expect(revoked).toMatchObject({
      role: "STAFF",
      state: "REVOKED",
      granted_by_profile_ref: ref(0x900),
      revoked_at: "2026-12-04T00:00:03.000Z",
      revoked_by_profile_ref: ref(0x901),
    });
  });

  it("TC-API-ADM-ROL-001-001 (c) an Administrator who also holds the Staff Role gets the same list, and an empty store is a 200 with { items: [], page: { next_cursor: null, has_more: false } }, not a 404", async () => {
    const both = rigWithRows(threeAssignments(), {
      principal: () => rolePrincipal("admin_and_staff"),
    });
    expect((await both.listRoles()).status).toBe(200);
    expect(both.roles.listCalls).toHaveLength(1);
    const r = rigWithRows([]);
    const res = await r.listRoles();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      withMeta(res, { items: [], page: { next_cursor: null, has_more: false } }),
    );
  });

  it("TC-API-ADM-ROL-001-001 (d) limit 1 and limit 100 are accepted and reach the store as numbers; an empty query is limit 30", async () => {
    for (const [query, limit] of [
      ["", 30],
      ["?limit=1", 1],
      ["?limit=100", 100],
    ] as const) {
      const r = rigWithRows(threeAssignments());
      const res = await r.listRoles(query);
      expect(res.status, query).toBe(200);
      expect(r.roles.listCalls, query).toEqual([{ filter: {}, page: { after: undefined, limit } }]);
    }
  });

  it("TC-API-ADM-ROL-001-001 (e) each filter reaches the store as the normalized value and the page holds only the matching rows: role, state, the target Profile (an upper-case reference is lower-cased) and the two instants as UTC strings of six fractional digits (plan v1.2 F-1)", async () => {
    const rows = [
      assignmentRow(1, { role: "ADMINISTRATOR", targetProfileRef: ref(0x8a1) }),
      assignmentRow(2, { role: "STAFF", state: "ACTIVE", targetProfileRef: ref(0x8ab) }),
      assignmentRow(3, {
        role: "STAFF",
        state: "REVOKED",
        targetProfileRef: ref(0x8ab),
        revokedAt: "2026-12-04T00:00:00.000Z",
        revokedByProfileRef: ref(0x901),
      }),
      assignmentRow(4, { role: "STAFF", state: "ACTIVE", targetProfileRef: ref(0x8a4) }),
    ];
    const cases: [string, RoleAssignmentFilterLike, number[]][] = [
      ["?role=ADMINISTRATOR", { role: "ADMINISTRATOR" }, [1]],
      ["?role=STAFF", { role: "STAFF" }, [4, 3, 2]],
      ["?state=REVOKED", { state: "REVOKED" }, [3]],
      ["?state=ACTIVE", { state: "ACTIVE" }, [4, 2, 1]],
      ["?role=STAFF&state=ACTIVE", { role: "STAFF", state: "ACTIVE" }, [4, 2]],
      [`?target_profile_ref=${ref(0x8ab)}`, { targetProfileRef: ref(0x8ab) }, [3, 2]],
      [`?target_profile_ref=${ref(0x8ab).toUpperCase()}`, { targetProfileRef: ref(0x8ab) }, [3, 2]],
      [
        "?granted_from=2026-12-01T00:00:02.000Z",
        { grantedFrom: "2026-12-01T00:00:02.000000Z" },
        [4, 3, 2],
      ],
      [
        "?granted_to=2026-12-01T00:00:02.000Z",
        { grantedTo: "2026-12-01T00:00:02.000000Z" },
        [2, 1],
      ],
      [
        "?granted_from=2026-12-01T00:00:02.000Z&granted_to=2026-12-01T00:00:03.000Z",
        { grantedFrom: "2026-12-01T00:00:02.000000Z", grantedTo: "2026-12-01T00:00:03.000000Z" },
        [3, 2],
      ],
      [
        `?role=STAFF&state=REVOKED&target_profile_ref=${ref(0x8ab)}&granted_from=2026-12-01T00:00:00.000Z&granted_to=2026-12-01T00:00:09.000Z&limit=5`,
        {
          role: "STAFF",
          state: "REVOKED",
          targetProfileRef: ref(0x8ab),
          grantedFrom: "2026-12-01T00:00:00.000000Z",
          grantedTo: "2026-12-01T00:00:09.000000Z",
        },
        [3],
      ],
    ];
    for (const [query, filter, expected] of cases) {
      const r = rigWithRows(rows);
      const res = await r.listRoles(query);
      expect(res.status, query).toBe(200);
      expect(r.roles.listCalls, query).toHaveLength(1);
      expect(r.roles.listCalls[0]?.filter, query).toEqual(filter);
      expect(idsOf(await res.json()), query).toEqual(expected.map((n) => ref(0x700 + n)));
    }
  });

  it("TC-API-ADM-ROL-001-001 (e2) the store gets the canonical instant (plan v1.2 F-1): granted_from rounded up and granted_to rounded down to the microsecond as `YYYY-MM-DDTHH:MM:SS.ffffffZ` in UTC, so one instant spelled with whole seconds or any number of fractional digits reaches the store as one string, a carry crosses second, day and year, and the page is what the instant itself selects", async () => {
    // [as sent, granted_from as the store gets it, granted_to as the store gets it]
    const spellings: [string, string, string][] = [
      ["2026-12-01T00:00:00Z", "2026-12-01T00:00:00.000000Z", "2026-12-01T00:00:00.000000Z"],
      ["2026-12-01T00:00:00.0Z", "2026-12-01T00:00:00.000000Z", "2026-12-01T00:00:00.000000Z"],
      ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000000Z", "2026-12-01T00:00:00.000000Z"],
      ["2026-12-01T00:00:00.000000Z", "2026-12-01T00:00:00.000000Z", "2026-12-01T00:00:00.000000Z"],
      [
        "2026-12-01T00:00:00.0000000Z",
        "2026-12-01T00:00:00.000000Z",
        "2026-12-01T00:00:00.000000Z",
      ],
      ["2026-12-01T00:00:00.5Z", "2026-12-01T00:00:00.500000Z", "2026-12-01T00:00:00.500000Z"],
      ["2026-12-01T00:00:00.123Z", "2026-12-01T00:00:00.123000Z", "2026-12-01T00:00:00.123000Z"],
      ["2026-12-01T00:00:00.123456Z", "2026-12-01T00:00:00.123456Z", "2026-12-01T00:00:00.123456Z"],
      // Nine digits whose last three are zero: no rounding.
      [
        "2026-12-01T00:00:00.123456000Z",
        "2026-12-01T00:00:00.123456Z",
        "2026-12-01T00:00:00.123456Z",
      ],
      // An excess below the microsecond: from goes up to the next microsecond, to drops to the one below.
      [
        "2026-12-01T00:00:00.0000001Z",
        "2026-12-01T00:00:00.000001Z",
        "2026-12-01T00:00:00.000000Z",
      ],
      [
        "2026-12-01T00:00:00.0000009Z",
        "2026-12-01T00:00:00.000001Z",
        "2026-12-01T00:00:00.000000Z",
      ],
      [
        "2026-12-01T00:00:00.1234561Z",
        "2026-12-01T00:00:00.123457Z",
        "2026-12-01T00:00:00.123456Z",
      ],
      [
        "2026-12-01T00:00:00.123456999Z",
        "2026-12-01T00:00:00.123457Z",
        "2026-12-01T00:00:00.123456Z",
      ],
      // The carry of the round-up: .9999991 is the next second, then the next day, then the next year.
      [
        "2026-12-01T00:00:00.9999991Z",
        "2026-12-01T00:00:01.000000Z",
        "2026-12-01T00:00:00.999999Z",
      ],
      [
        "2026-12-01T23:59:59.9999999Z",
        "2026-12-02T00:00:00.000000Z",
        "2026-12-01T23:59:59.999999Z",
      ],
      [
        "2026-12-31T23:59:59.9999999Z",
        "2027-01-01T00:00:00.000000Z",
        "2026-12-31T23:59:59.999999Z",
      ],
    ];
    for (const [sent, from, to] of spellings) {
      const r = rigWithRows(threeAssignments());
      expect((await r.listRoles(`?granted_from=${sent}`)).status, sent).toBe(200);
      expect((await r.listRoles(`?granted_to=${sent}`)).status, sent).toBe(200);
      expect((await r.listRoles(`?granted_from=${sent}&granted_to=${sent}`)).status, sent).toBe(
        200,
      );
      expect(
        r.roles.listCalls.map((call) => call.filter),
        sent,
      ).toEqual([{ grantedFrom: from }, { grantedTo: to }, { grantedFrom: from, grantedTo: to }]);
    }
    // The page is what the instant selects: row 2 is granted at 00:00:02.000. A range that ends 0.9 microsecond after it
    // keeps it; a range that starts 0.1 microsecond after it drops it.
    const r = rigWithRows(threeAssignments());
    const upTo = await r.listRoles("?granted_to=2026-12-01T00:00:02.0000009Z");
    expect(idsOf(await upTo.json())).toEqual([ref(0x702), ref(0x701)]);
    const from = await r.listRoles("?granted_from=2026-12-01T00:00:02.0000001Z");
    expect(idsOf(await from.json())).toEqual([ref(0x703)]);
  });

  it("TC-API-ADM-ROL-001-001 (e3) an instant that is not a UTC `Z` datetime is still 400 VALIDATION_FAILED and the store is not read: an offset (also `+00:00`) with whole seconds, milliseconds or more than six digits, no zone, a date alone, hours and minutes alone, an empty fraction, a space for the T and an hour or month out of range (plan v1.2 F-1 changes nothing about what is accepted)", async () => {
    for (const sent of [
      "2026-12-01T09:00:00+09:00",
      "2026-12-01T09:00:00.000+09:00",
      "2026-12-01T00:00:00.0000001+00:00",
      "2026-12-01T00:00:00.000000-00:00",
      "2026-12-01T00:00:00.000000",
      "2026-12-01T00:00:00",
      "2026-12-01",
      "2026-12-01T00:00Z",
      "2026-12-01T00:00:00.Z",
      "2026-12-01 00:00:00Z",
      "2026-12-01T24:00:00Z",
      "2026-13-01T00:00:00Z",
    ]) {
      const encoded = sent.replaceAll("+", "%2B");
      for (const name of ["granted_from", "granted_to"]) {
        const r = rigWithRows(threeAssignments());
        await badRequest(await r.listRoles(`?${name}=${encoded}`));
        expect(r.roles.listCalls, `${name}=${sent}`).toEqual([]);
      }
    }
  });

  it("TC-API-ADM-ROL-001-001 (e4) every instant the schema accepts is a bound, at the edges of the four-digit years too: year 0000 (1 BC) is kept as written, a granted_from that rounds up past 9999-12-31T23:59:59.999999 is 10000-01-01T00:00:00.000000Z, and none of them is a 400; a reversed range among them is asked of the store like any other (SPEC-110 §48.3, UCR-110-025 item 5: no 400 for seven or more fractional digits, the comparison is kept for every instant the database can hold)", async () => {
    const accepted: [string, Record<string, string>][] = [
      ["?granted_from=0000-01-01T00:00:00Z", { grantedFrom: "0000-01-01T00:00:00.000000Z" }],
      ["?granted_to=0000-01-01T00:00:00Z", { grantedTo: "0000-01-01T00:00:00.000000Z" }],
      // 0000 is a leap year (1 BC in the proleptic Gregorian calendar).
      ["?granted_to=0000-02-29T12:00:00.5Z", { grantedTo: "0000-02-29T12:00:00.500000Z" }],
      [
        "?granted_from=0000-12-31T23:59:59.9999999Z",
        { grantedFrom: "0001-01-01T00:00:00.000000Z" },
      ],
      ["?granted_to=0000-12-31T23:59:59.9999999Z", { grantedTo: "0000-12-31T23:59:59.999999Z" }],
      [
        "?granted_from=9999-12-31T23:59:59.9999999Z",
        { grantedFrom: "10000-01-01T00:00:00.000000Z" },
      ],
      [
        "?granted_from=9999-12-31T23:59:59.9999991Z",
        { grantedFrom: "10000-01-01T00:00:00.000000Z" },
      ],
      ["?granted_to=9999-12-31T23:59:59.9999999Z", { grantedTo: "9999-12-31T23:59:59.999999Z" }],
      ["?granted_to=9999-12-31T23:59:59.999999Z", { grantedTo: "9999-12-31T23:59:59.999999Z" }],
      ["?granted_from=9999-12-31T23:59:59.999999Z", { grantedFrom: "9999-12-31T23:59:59.999999Z" }],
      ["?granted_from=9999-12-31T23:59:59Z", { grantedFrom: "9999-12-31T23:59:59.000000Z" }],
      ["?granted_from=0001-01-01T00:00:00Z", { grantedFrom: "0001-01-01T00:00:00.000000Z" }],
      ["?granted_to=0001-01-01T00:00:00Z", { grantedTo: "0001-01-01T00:00:00.000000Z" }],
      [
        "?granted_from=0000-01-01T00:00:00Z&granted_to=9999-12-31T23:59:59.9999999Z",
        { grantedFrom: "0000-01-01T00:00:00.000000Z", grantedTo: "9999-12-31T23:59:59.999999Z" },
      ],
      // Reversed: an empty page, not a 400.
      [
        "?granted_from=0001-01-01T00:00:00Z&granted_to=0000-01-01T00:00:00Z",
        { grantedFrom: "0001-01-01T00:00:00.000000Z", grantedTo: "0000-01-01T00:00:00.000000Z" },
      ],
      [
        "?granted_from=9999-12-31T23:59:59.9999999Z&granted_to=9999-12-31T23:59:59.999999Z",
        { grantedFrom: "10000-01-01T00:00:00.000000Z", grantedTo: "9999-12-31T23:59:59.999999Z" },
      ],
    ];
    for (const [query, filter] of accepted) {
      const r = rigWithRows(threeAssignments());
      expect((await r.listRoles(query)).status, query).toBe(200);
      expect(r.roles.listCalls, query).toHaveLength(1);
      expect(r.roles.listCalls[0]?.filter, query).toEqual(filter);
    }
    // A year-0000 bound is bound to its cursor like any other: the cursor is good for every spelling of the same canonical
    // instant and 400 for another (Acceptance 48).
    const r = rigWithRows(threeAssignments());
    const first = await r.listRoles("?limit=1&granted_from=0000-01-01T00:00:00Z");
    const token = (await first.json()).data.page.next_cursor as string;
    expect(token).toEqual(expect.any(String));
    expect(
      (await r.listRoles(`?limit=1&granted_from=0000-01-01T00:00:00.0Z&cursor=${token}`)).status,
    ).toBe(200);
    await badRequest(
      await r.listRoles(`?limit=1&granted_from=0001-01-01T00:00:00Z&cursor=${token}`),
    );
  });

  it("TC-API-ADM-ROL-001-001 (e') a range whose granted_from is after its granted_to is not a 400: the store is asked and the answer is an empty page (no refusal is specified, plan G-8)", async () => {
    const r = rigWithRows(threeAssignments());
    const res = await r.listRoles(
      "?granted_from=2026-12-01T00:00:03.000Z&granted_to=2026-12-01T00:00:01.000Z",
    );
    expect(res.status).toBe(200);
    expect(r.roles.listCalls).toHaveLength(1);
    expect((await res.json()).data).toEqual({
      items: [],
      page: { next_cursor: null, has_more: false },
    });
  });

  it("TC-API-ADM-ROL-001-001 (f) a page with more rows has_more true and a next_cursor that opens, with the same key and the same filter, to the last item's (sortKey, role_assignment_ref); the last page has null / false and the pages together hold every row once", async () => {
    const r = rigWithRows(threeAssignments());
    const first = await r.listRoles("?limit=2");
    expect(first.status).toBe(200);
    const page = (await first.json()).data as {
      items: { role_assignment_ref: string }[];
      page: { next_cursor: string | null; has_more: boolean };
    };
    expect(page.items.map((item) => item.role_assignment_ref)).toEqual([ref(0x703), ref(0x702)]);
    expect(page.page.has_more).toBe(true);
    expect(page.page.next_cursor).toEqual(expect.any(String));
    const token = page.page.next_cursor as string;
    expect(openRoleCursor(token)).toEqual({
      sortKey: sortKeyOf("2026-12-01T00:00:02.000Z"),
      roleAssignmentRef: ref(0x702),
    });
    expect(openRoleCursor(token, {}, syntheticCursorKey(21, 1))).toBeUndefined();

    const second = await r.listRoles(`?limit=2&cursor=${token}`);
    expect(second.status).toBe(200);
    const last = (await second.json()).data;
    expect(
      last.items.map((item: { role_assignment_ref: string }) => item.role_assignment_ref),
    ).toEqual([ref(0x701)]);
    expect(last.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-ADM-ROL-001-001 (g) the next cursor is the store's last row even when the store answers hasMore with a fixed result, no cursor is issued when hasMore is false, and the cursor of a filtered page is bound to that filter", async () => {
    const r = rigWithRows([]);
    r.roles.setList({
      kind: "listed",
      assignments: [assignmentRow(2), assignmentRow(1)],
      hasMore: true,
    });
    const more = await r.listRoles(
      `?limit=2&role=STAFF&target_profile_ref=${ref(0x8ab).toUpperCase()}`,
    );
    expect(more.status).toBe(200);
    const token = (await more.json()).data.page.next_cursor as string;
    const filter = { role: "STAFF", target_profile_ref: ref(0x8ab) };
    expect(openRoleCursor(token, filter)).toEqual({
      sortKey: sortKeyOf("2026-12-01T00:00:01.000Z"),
      roleAssignmentRef: ref(0x701),
    });
    expect(openRoleCursor(token, { role: "STAFF" })).toBeUndefined();
    expect(openRoleCursor(token)).toBeUndefined();
    r.roles.setList({
      kind: "listed",
      assignments: [assignmentRow(2), assignmentRow(1)],
      hasMore: false,
    });
    const done = await r.listRoles("?limit=2");
    expect((await done.json()).data.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-ADM-ROL-001-001 (h) the answer follows the Principal's own authority only: a header or a query naming a Role, a Capability or a Profile does not make a Staff-only Principal an Administrator (403, the store is not read; DEV-API-005, AR-ROLE-004)", async () => {
    const r = rigWithRows(threeAssignments(), { principal: () => rolePrincipal("staff_only") });
    const res = await r.listRoles("", {
      ...bearer,
      "X-Role": "ADMINISTRATOR",
      "X-Capabilities": "role_assignment.manage",
      "X-Profile-Ref": ADMIN_PROFILE_REF,
    });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
    const query = await r.listRoles(`?role=ADMINISTRATOR&target_profile_ref=${ADMIN_PROFILE_REF}`);
    expect(query.status).toBe(403);
    expect(r.roles.listCalls).toEqual([]);
  });

  it("TC-API-ADM-ROL-001-001 the order of the guard is token, then Principal, then the store", async () => {
    const r = rigWithRows(threeAssignments());
    await r.listRoles();
    const verify = r.order.indexOf("verify");
    const principal = r.order.indexOf("db");
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(principal).toBeGreaterThan(verify);
    expect(r.roles.listCalls).toHaveLength(1);
  });
});

/** A cursor issued for the filter `query`, after the row 2 of `threeAssignments()`. */
const POSITION = { sortKey: sortKeyOf("2026-12-01T00:00:02.000Z"), roleAssignmentRef: ref(0x702) };
const badRequest = async (res: Response) => {
  expect(res.status).toBe(400);
  const text = await res.text();
  const body = JSON.parse(text) as {
    data?: unknown;
    error: { code: string; details: unknown; retryable: boolean };
  };
  expect(body.error).toMatchObject({
    code: "VALIDATION_FAILED",
    details: null,
    retryable: false,
  });
  expect(body).not.toHaveProperty("data");
  expect(text).not.toContain('"items"');
  expect(text).not.toContain('"page"');
  return text;
};

describe("TC-API-ADM-ROL-001-002 the cursor is signed and bound to the Operation and the normalized filter, never to the limit (SPEC-110 §12 API-QRY-004 / API-QRY-005, §48.3, Acceptance 48)", () => {
  it("TC-API-ADM-ROL-001-002 a valid cursor reaches the store as the decoded position with the limit of the query, and a cursor issued under the default limit is good for another limit (limit is not bound by the cursor)", async () => {
    const r = rigWithRows(threeAssignments());
    const token = issueRoleCursor(POSITION);
    for (const limit of [1, 5, 100]) {
      const res = await r.listRoles(`?limit=${limit}&cursor=${token}`);
      expect(res.status, `limit ${limit}`).toBe(200);
    }
    expect(r.roles.listCalls.map((call) => call.page)).toEqual(
      [1, 5, 100].map((limit) => ({
        after: { grantedAt: POSITION.sortKey, roleAssignmentRef: POSITION.roleAssignmentRef },
        limit,
      })),
    );
    const res = await r.listRoles(`?cursor=${token}`);
    expect(
      (await res.json()).data.items.map(
        (item: { role_assignment_ref: string }) => item.role_assignment_ref,
      ),
    ).toEqual([ref(0x701)]);
  });

  it("TC-API-ADM-ROL-001-002 a cursor of a filtered query is good for the same filter however it is spelled (an upper-case target reference is the same filter) and for another limit", async () => {
    const query = { role: "STAFF", state: "ACTIVE", target_profile_ref: ref(0x8ab) };
    const token = issueRoleCursor(POSITION, query);
    const r = rigWithRows(threeAssignments());
    const same = await r.listRoles(
      `?role=STAFF&state=ACTIVE&target_profile_ref=${ref(0x8ab).toUpperCase()}&limit=7&cursor=${token}`,
    );
    expect(same.status).toBe(200);
    expect(r.roles.listCalls[0]?.page.after).toEqual({
      grantedAt: POSITION.sortKey,
      roleAssignmentRef: POSITION.roleAssignmentRef,
    });
    // The binding is the canonical instant: UTC with six fractional digits (plan v1.2 F-1).
    const dates = {
      granted_from: "2026-12-01T00:00:00.000000Z",
      granted_to: "2026-12-01T00:00:09.000000Z",
    };
    const dated = issueRoleCursor(POSITION, dates);
    const sameDates = await r.listRoles(
      `?granted_from=2026-12-01T00:00:00.000Z&granted_to=2026-12-01T00:00:09.000Z&cursor=${dated}`,
    );
    expect(sameDates.status).toBe(200);
  });

  it("TC-API-ADM-ROL-001-002 (b) a cursor is good for the same instant however it is spelled (whole seconds, 1 to 9 fractional digits, a sub-microsecond excess that rounds to the same canonical value) and the store gets the canonical instant and the decoded position; another instant is 400 and the store is not read (plan v1.2 F-1, API-QRY-005)", async () => {
    const dates = {
      granted_from: "2026-12-01T00:00:00.000000Z",
      granted_to: "2026-12-01T00:00:09.000000Z",
    };
    const token = issueRoleCursor(POSITION, dates);
    const fromSpellings = [
      "2026-12-01T00:00:00Z",
      "2026-12-01T00:00:00.0Z",
      "2026-12-01T00:00:00.000Z",
      "2026-12-01T00:00:00.000000Z",
      "2026-12-01T00:00:00.000000000Z",
      // Rounded up: one nanosecond is the next microsecond, not this one, so these are another instant (checked below).
    ];
    const toSpellings = [
      "2026-12-01T00:00:09Z",
      "2026-12-01T00:00:09.0Z",
      "2026-12-01T00:00:09.000Z",
      "2026-12-01T00:00:09.000000Z",
      "2026-12-01T00:00:09.000000000Z",
      // Rounded down: 0.9 microsecond past the second is the same microsecond.
      "2026-12-01T00:00:09.0000009Z",
      "2026-12-01T00:00:09.000000999Z",
    ];
    // One rig per request: the self_read limit (TC-API-ADM-ROL-001-008) is not what this case is about.
    const calls: { filter: unknown; page: { after: unknown } }[] = [];
    for (const from of fromSpellings)
      for (const to of toSpellings) {
        const r = rigWithRows(threeAssignments());
        const res = await r.listRoles(`?granted_from=${from}&granted_to=${to}&cursor=${token}`);
        expect(res.status, `${from} ${to}`).toBe(200);
        calls.push(...r.roles.listCalls);
      }
    expect(calls).toHaveLength(fromSpellings.length * toSpellings.length);
    for (const call of calls) {
      expect(call.filter).toEqual({
        grantedFrom: "2026-12-01T00:00:00.000000Z",
        grantedTo: "2026-12-01T00:00:09.000000Z",
      });
      expect(call.page.after).toEqual({
        grantedAt: POSITION.sortKey,
        roleAssignmentRef: POSITION.roleAssignmentRef,
      });
    }
    // Each of these is another instant (or the same instant in the other direction of rounding): 400, nothing read.
    const others = [
      "granted_from=2026-12-01T00:00:00.000001Z&granted_to=2026-12-01T00:00:09.000000Z",
      "granted_from=2026-12-01T00:00:00.0000001Z&granted_to=2026-12-01T00:00:09.000000Z",
      "granted_from=2026-12-01T00:00:00.000000Z&granted_to=2026-12-01T00:00:09.000001Z",
      "granted_from=2026-12-01T00:00:00.000000Z&granted_to=2026-12-01T00:00:08.999999Z",
      "granted_from=2026-12-01T00:00:01Z&granted_to=2026-12-01T00:00:09Z",
      "granted_from=2026-12-01T00:00:00Z&granted_to=2026-12-01T00:00:10Z",
      "granted_from=2026-11-30T23:59:59.999999Z&granted_to=2026-12-01T00:00:09Z",
    ];
    for (const query of others) {
      const rejected = rigWithRows(threeAssignments());
      const text = await badRequest(await rejected.listRoles(`?${query}&cursor=${token}`));
      expect(text, query).not.toContain(token);
      expect(rejected.roles.listCalls, query).toEqual([]);
    }
    // Rounding up carries into the second: 00:00:00.9999999 is 00:00:01, the same binding as a cursor issued for 00:00:01.
    const carried = issueRoleCursor(POSITION, { granted_from: "2026-12-01T00:00:01.000000Z" });
    const carry = rigWithRows(threeAssignments());
    expect(
      (await carry.listRoles(`?granted_from=2026-12-01T00:00:00.9999999Z&cursor=${carried}`))
        .status,
    ).toBe(200);
    // A cursor issued by the API for one spelling opens for another: the walk does not depend on how the client writes the instant.
    const walk = rigWithRows(threeAssignments());
    const first = await walk.listRoles(
      "?limit=1&granted_from=2026-12-01T00:00:00Z&granted_to=2026-12-01T00:00:09.0000001Z",
    );
    expect(first.status).toBe(200);
    const next = (await first.json()).data.page.next_cursor as string;
    expect(typeof next).toBe("string");
    expect(
      openRoleCursor(next, {
        granted_from: "2026-12-01T00:00:00.000000Z",
        granted_to: "2026-12-01T00:00:09.000000Z",
      }),
    ).toBeDefined();
    for (const [from, to] of [
      ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:09.0000009Z"],
      ["2026-12-01T00:00:00.000000Z", "2026-12-01T00:00:09Z"],
    ] as const) {
      const again = await walk.listRoles(
        `?limit=1&granted_from=${from}&granted_to=${to}&cursor=${next}`,
      );
      expect(again.status, `${from} ${to}`).toBe(200);
    }
    const wrong = rigWithRows(threeAssignments());
    await badRequest(
      await wrong.listRoles(
        `?limit=1&granted_from=2026-12-01T00:00:00Z&granted_to=2026-12-01T00:00:09.000001Z&cursor=${next}`,
      ),
    );
  });

  it("TC-API-ADM-ROL-001-002 a cursor reused with another filter is 400 VALIDATION_FAILED (details null, no data, no token echoed): a changed role, state, target Profile or instant, an added filter and a dropped one; the store is not read and the first page is not returned instead", async () => {
    const base = { role: "STAFF" };
    const token = issueRoleCursor(POSITION, base);
    const control = rigWithRows(threeAssignments());
    expect((await control.listRoles(`?role=STAFF&cursor=${token}`)).status).toBe(200);

    const others = [
      `?role=ADMINISTRATOR&cursor=${token}`,
      `?cursor=${token}`,
      `?role=STAFF&state=ACTIVE&cursor=${token}`,
      `?role=STAFF&state=REVOKED&cursor=${token}`,
      `?role=STAFF&target_profile_ref=${ref(0x8ab)}&cursor=${token}`,
      `?role=STAFF&granted_from=2026-12-01T00:00:00.000Z&cursor=${token}`,
      `?role=STAFF&granted_to=2026-12-01T00:00:09.000Z&cursor=${token}`,
      `?state=ACTIVE&cursor=${token}`,
    ];
    for (const query of others) {
      const r = rigWithRows(threeAssignments());
      const text = await badRequest(await r.listRoles(query));
      expect(text, query).not.toContain(token);
      expect(r.roles.listCalls, query).toEqual([]);
    }
    // The target Profile and the instants are part of the binding too.
    const target = issueRoleCursor(POSITION, { target_profile_ref: ref(0x8ab) });
    const another = rigWithRows(threeAssignments());
    await badRequest(await another.listRoles(`?target_profile_ref=${ref(0x8ac)}&cursor=${target}`));
    const from = issueRoleCursor(POSITION, { granted_from: "2026-12-01T00:00:00.000000Z" });
    await badRequest(
      await another.listRoles(`?granted_from=2026-12-01T00:00:01.000Z&cursor=${from}`),
    );
    expect(another.roles.listCalls).toEqual([]);
  });

  it("TC-API-ADM-ROL-001-002 a tampered cursor (a character of the MAC, a character of the payload, the tail cut off, text that is not base64url) is 400 and the store is not read", async () => {
    const token = issueRoleCursor(POSITION);
    const flip = (index: number) =>
      token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
    const cases: [string, string][] = [
      ["MAC first character", flip(0)],
      ["MAC middle character", flip(20)],
      ["payload character", flip(60)],
      ["tail cut by 1", token.slice(0, -1)],
      ["tail cut by 8", token.slice(0, -8)],
      ["not base64url", "not a cursor!"],
      ["plus", `${token.slice(0, 40)}+${token.slice(41)}`],
    ];
    for (const [label, value] of cases) {
      const r = rigWithRows(threeAssignments());
      const text = await badRequest(await r.listRoles(`?cursor=${encodeURIComponent(value)}`));
      expect(text, label).not.toContain(value);
      expect(r.roles.listCalls, label).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-001-002 a cursor signed for another Operation (API-ADM-ORD-001 and the owner Order list API-ORD-001, with the same key, position and filter) is 400 and the store is not read; the cursor of this Operation is the control", async () => {
    const tuple = z.tuple([z.string().regex(MICRO_UTC)]);
    const keys = defineListCursor({ operationId: "API-ADM-ROL-001", keys: tuple });
    const position = {
      keys: [POSITION.sortKey] as [string],
      publicRef: POSITION.roleAssignmentRef,
    };
    const control = keys.encode(LIST_KEY, position, {});
    const ok = rigWithRows(threeAssignments());
    expect((await ok.listRoles(`?cursor=${control}`)).status).toBe(200);
    for (const operationId of ["API-ADM-ORD-001", "API-ORD-001", "API-ADM-ROL-002"]) {
      const token = defineListCursor({ operationId, keys: tuple }).encode(LIST_KEY, position, {});
      const r = rigWithRows(threeAssignments());
      await badRequest(await r.listRoles(`?cursor=${token}`));
      expect(r.roles.listCalls, operationId).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-001-002 a cursor signed with another key, or with an older key version, is 400 and the store is not read; the key of the app decides", async () => {
    const v2 = syntheticCursorKey(13, 2);
    const control = issueRoleCursor(POSITION, {}, v2);
    const current = rigWithRows(threeAssignments(), { cursorKey: v2 });
    expect((await current.listRoles(`?cursor=${control}`)).status).toBe(200);
    for (const [label, token] of [
      ["another key, same version", issueRoleCursor(POSITION, {}, syntheticCursorKey(21, 2))],
      ["older key version, same bytes", issueRoleCursor(POSITION, {}, LIST_KEY)],
      ["older key version, other bytes", issueRoleCursor(POSITION, {}, syntheticCursorKey(21, 1))],
    ] as const) {
      const r = rigWithRows(threeAssignments(), { cursorKey: v2 });
      await badRequest(await r.listRoles(`?cursor=${token}`));
      expect(r.roles.listCalls, label).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-001-002 the next_cursor of a 200 carries only the version, the key version, one microsecond instant and the Role Assignment's lower-case reference: no Profile reference, no numeric id, at most 512 characters", async () => {
    const r = rigWithRows(
      threeAssignments().map((row) => ({ ...row, targetProfileRef: ADMIN_PROFILE_REF })),
    );
    const res = await r.listRoles("?limit=2");
    expect(res.status).toBe(200);
    const token = (await res.json()).data.page.next_cursor as string;
    expect(token.length).toBeLessThanOrEqual(512);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    const bytes = Buffer.from(token, "base64url");
    const payload = JSON.parse(bytes.subarray(32).toString("utf8")) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["k", "kv", "r", "v"]);
    expect(payload.kv).toBe(LIST_KEY.version);
    expect(payload.k).toEqual([sortKeyOf("2026-12-01T00:00:02.000Z")]);
    expect((payload.k as string[])[0]).toMatch(MICRO_UTC);
    expect(payload.r).toBe(ref(0x702));
    expect(bytes.subarray(32).toString("utf8")).not.toContain(ADMIN_PROFILE_REF);
  });

  it("TC-API-ADM-ROL-001-002 (e) a reversed range (granted_from after granted_to) is checked like any other filter first: a cursor issued for another filter is 400 VALIDATION_FAILED and the store is not read; a cursor issued for the reversed range itself, and no cursor, reach the store with the canonical values (SPEC-110 §48.3, UCR-110-025 items 2 and 6, Acceptance 48 / 64)", async () => {
    const reversed = {
      granted_from: "2026-12-01T00:00:09.000000Z",
      granted_to: "2026-12-01T00:00:00.000000Z",
    };
    const query = `granted_from=${reversed.granted_from}&granted_to=${reversed.granted_to}`;
    // A cursor of the range before it was reversed, of no range, and of the range rounded the other way: all another filter.
    for (const filter of [
      { granted_from: reversed.granted_to, granted_to: reversed.granted_from },
      {},
      { granted_from: "2026-12-01T00:00:09.000001Z", granted_to: reversed.granted_to },
    ]) {
      const token = issueRoleCursor(POSITION, filter);
      const r = rigWithRows(threeAssignments());
      const text = await badRequest(await r.listRoles(`?${query}&cursor=${token}`));
      expect(text, JSON.stringify(filter)).not.toContain(token);
      expect(r.roles.listCalls, JSON.stringify(filter)).toEqual([]);
    }
    // The same reversed range, spelled with sub-microsecond digits that round to it, keeps its own cursor.
    const own = issueRoleCursor(POSITION, reversed);
    const withOwn = rigWithRows(threeAssignments());
    const res = await withOwn.listRoles(
      `?granted_from=2026-12-01T00:00:08.9999999Z&granted_to=2026-12-01T00:00:00.0000009Z&cursor=${own}`,
    );
    expect(res.status).toBe(200);
    expect(withOwn.roles.listCalls).toHaveLength(1);
    expect(withOwn.roles.listCalls[0]?.filter).toEqual({
      grantedFrom: reversed.granted_from,
      grantedTo: reversed.granted_to,
    });
    const noCursor = rigWithRows(threeAssignments());
    expect((await noCursor.listRoles(`?${query}`)).status).toBe(200);
    expect(noCursor.roles.listCalls).toHaveLength(1);
  });
});

describe("TC-API-ADM-ROL-001-003 failures of the store and of the configuration are 5xx and never an empty list (SPEC-110 §51, §21, DEV-API-003, REL-DB-009)", () => {
  it("TC-API-ADM-ROL-001-003 (a) an unavailable store is 503 DATABASE_TEMPORARY_FAILURE, retryable, with no data (never an empty list), and the store was asked once", async () => {
    const r = rigWithRows(threeAssignments());
    r.roles.inject("FP.DB.INSIDE_STATEMENT");
    const res = await r.listRoles();
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      data?: unknown;
      error: { code: string; retryable: boolean };
    };
    expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
    expect(body).not.toHaveProperty("data");
    expect(r.roles.listCalls).toHaveLength(1);
  });

  it("TC-API-ADM-ROL-001-003 (b) a store that throws is 500 INTERNAL_ERROR and one that throws SQLSTATE 57014 is 503 DATABASE_TEMPORARY_FAILURE, neither with data", async () => {
    const boom = rigWithRows(threeAssignments());
    boom.roles.inject("ROLE.STORE_THROWS");
    const failed = await boom.listRoles();
    expect(failed.status).toBe(500);
    expect((await errorOf(failed)).code).toBe("INTERNAL_ERROR");
    const timeout = rigWithRows(threeAssignments());
    timeout.roles.inject("ROLE.STATEMENT_TIMEOUT");
    const unavailable = await timeout.listRoles();
    expect(unavailable.status).toBe(503);
    const body = (await unavailable.json()) as { data?: unknown; error: { code: string } };
    expect(body.error.code).toBe("DATABASE_TEMPORARY_FAILURE");
    expect(body).not.toHaveProperty("data");
  });

  it("TC-API-ADM-ROL-001-003 (c) a row that does not fit the response schema is 500 INTERNAL_ERROR and no data is sent: an ACTIVE row with revoked_at, an upper-case reference, a granted_at without milliseconds, an unknown Role, a REVOKED row with no revoked_at", async () => {
    const bad: RoleAssignmentRowLike[] = [
      assignmentRow(1, { revokedAt: "2026-12-04T00:00:00.000Z" }),
      assignmentRow(1, { roleAssignmentRef: ref(0x7ab).toUpperCase() }),
      assignmentRow(1, { grantedAt: "2026-12-01T01:02:03Z" }),
      assignmentRow(1, { role: "CUSTOMER" as unknown as "STAFF" }),
      assignmentRow(1, { state: "REVOKED", revokedAt: null }),
    ];
    for (const row of bad) {
      const r = rigWithRows([assignmentRow(2), row]);
      const res = await r.listRoles();
      expect(res.status, JSON.stringify(row)).toBe(500);
      const text = await res.text();
      const body = JSON.parse(text) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body).not.toHaveProperty("data");
      // The whole page is refused: the valid row is not sent either.
      expect(text).not.toContain(ref(0x702));
    }
  });

  it("TC-API-ADM-ROL-001-003 (d) a store that asks for a next page with a last row whose sort key is not microseconds in UTC is 500 INTERNAL_ERROR (a producer defect), not a cursor of a wrong shape", async () => {
    for (const sortKey of ["2026-12-01T00:00:01.000Z", "2026-12-01", "x"]) {
      const r = rigWithRows([]);
      r.roles.setList({
        kind: "listed",
        assignments: [assignmentRow(1, { sortKey })],
        hasMore: true,
      });
      const res = await r.listRoles("?limit=1");
      expect(res.status, sortKey).toBe(500);
      const body = (await res.json()) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body).not.toHaveProperty("data");
    }
  });

  it("TC-API-ADM-ROL-001-003 (e) an app given no roleAssignments dependency is 503 TEMPORARY_UNAVAILABLE (retryable, details null) for an Administrator, with and without a cursor", async () => {
    const token = issueRoleCursor(POSITION);
    for (const query of ["", "?limit=2", `?cursor=${token}`]) {
      const r = rigWithRows(threeAssignments(), { omitStore: true });
      const res = await r.listRoles(query);
      expect(res.status, query).toBe(503);
      expect(await errorOf(res), query).toMatchObject({
        code: "TEMPORARY_UNAVAILABLE",
        retryable: true,
        details: null,
      });
      expect(r.roles.listCalls, query).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-001-003 (f) an app given no listCursorKey is 503 TEMPORARY_UNAVAILABLE (retryable, details null), with and without a cursor, for a query that would be 400 and for a Principal that would be 403, and neither the Principal source nor the store is read (the key is checked before the guard, INF-SEC-007)", async () => {
    const token = issueRoleCursor(POSITION);
    for (const principal of ["admin", "staff_only", "no_role"] as const)
      for (const query of ["", "?limit=2", `?cursor=${token}`, "?limit=0", "?foo=1"]) {
        const r = rigWithRows(threeAssignments(), {
          omitCursorKey: true,
          principal: () => rolePrincipal(principal),
        });
        const res = await r.listRoles(query);
        expect(res.status, `${principal} ${query}`).toBe(503);
        expect(await errorOf(res), `${principal} ${query}`).toMatchObject({
          code: "TEMPORARY_UNAVAILABLE",
          retryable: true,
          details: null,
        });
        expect(r.principalReads(), `${principal} ${query}`).toBe(0);
        expect(r.roles.listCalls, `${principal} ${query}`).toEqual([]);
      }
  });
});

describe("TC-API-ADM-ROL-001-007 the query is the allowlist of SPEC-110 §48.3.7; anything else is 400 VALIDATION_FAILED before the store (API-QRY-001, API-QRY-002, API-QRY-003, API-ADM-READ-001)", () => {
  const BAD_QUERIES = [
    "?limit=0",
    "?limit=101",
    "?limit=-1",
    "?limit=abc",
    "?limit=1.5",
    "?limit=",
    "?cursor=",
    `?cursor=${"a".repeat(513)}`,
    "?limit=1&limit=2",
    "?cursor=a&cursor=b",
    "?role=staff",
    "?role=ADMIN",
    "?role=",
    "?role=STAFF&role=ADMINISTRATOR",
    "?role=STAFF,ADMINISTRATOR",
    "?state=active",
    "?state=PENDING",
    "?state=",
    "?state=ACTIVE&state=REVOKED",
    "?target_profile_ref=not-a-uuid",
    "?target_profile_ref=00000000-0000-0000-0000-000000000000",
    "?target_profile_ref=ffffffff-ffff-ffff-ffff-ffffffffffff",
    "?target_profile_ref=",
    `?target_profile_ref=${ref(0x8ab)}&target_profile_ref=${ref(0x8ac)}`,
    "?granted_from=2026-12-01",
    "?granted_from=2026-12-01T09:00:00.000%2B09:00",
    "?granted_from=yesterday",
    "?granted_from=",
    "?granted_to=2026-12-01T00:00:00",
    "?granted_to=",
    "?sort=granted_at",
    "?order_by=role",
    "?order=asc",
    "?offset=1",
    "?page=2",
    "?email=synthetic@example.com",
    "?display_name=synthetic",
    "?profile_ref=00000000-0000-4000-8000-0000000008ab",
    "?target_profile_id=1",
    "?foo=1",
    "?role=STAFF&foo=1",
    "?=1",
  ];
  for (const query of BAD_QUERIES)
    it(`TC-API-ADM-ROL-001-007 ${query.slice(0, 60)} is 400 VALIDATION_FAILED with details null, no data, and the store is not read`, async () => {
      const r = rigWithRows(threeAssignments());
      const res = await r.listRoles(query);
      await badRequest(res);
      expect(r.roles.listCalls).toEqual([]);
    });

  it("TC-API-ADM-ROL-001-007 the Principal is read before the query is judged: an Administrator with a bad query is 400, and the Principal source was read once", async () => {
    const r = rigWithRows(threeAssignments());
    await badRequest(await r.listRoles("?foo=1"));
    expect(r.principalReads()).toBe(1);
  });
});

describe("TC-API-ADM-ROL-001-008 the Operation is in the self_read class: Stage 2 counts it per subject and a refused request never reads the store (SPEC-110 §56.1, §24.1, API-RLC-001)", () => {
  it("TC-API-ADM-ROL-001-008 with a burst of 1 the second request of the same Administrator is 429 and the store was read once; the 429 is not a 403 and not a 400", async () => {
    const r = rigWithRows(threeAssignments(), { overrides: selfRead(1, 120) });
    expect((await r.listRoles()).status).toBe(200);
    const second = await r.listRoles();
    expect(second.status).toBe(429);
    expect((await errorOf(second)).code).not.toBe("AUTHORIZATION_DENIED");
    expect(r.roles.listCalls).toHaveLength(1);
  });

  it("TC-API-ADM-ROL-001-008 a per-IP limit of 1 refuses the second request in Stage 1, before the token is verified or the Principal source is read", async () => {
    const r = rigWithRows(threeAssignments(), { overrides: selfRead(30, 120, 1) });
    await r.listRoles();
    const readsBefore = r.principalReads();
    const second = await r.listRoles();
    expect(second.status).toBe(429);
    expect(r.principalReads()).toBe(readsBefore);
    expect(r.roles.listCalls).toHaveLength(1);
  });
});
