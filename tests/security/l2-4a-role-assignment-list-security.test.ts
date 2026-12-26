import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineListCursor } from "../../apps/api/src/api/pagination.ts";
import { errorOf } from "../harness/api/owner-order-detail.ts";
import {
  ADMIN_PROFILE_REF,
  assignmentRow,
  capabilityDenials,
  createRecordingRoleAssignmentStore,
  failClosedOf,
  issueRoleCursor,
  LIST_KEY,
  MICRO_UTC,
  type RoleAssignmentRigOptions,
  type RoleAssignmentRowLike,
  type RolePrincipalKind,
  ref,
  roleAssignmentRig,
  roleListBinding,
  rolePrincipal,
  SUMMARY_KEYS,
  sortKeyOf,
  threeAssignments,
} from "../harness/api/role-assignment-rig.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L2-4a C1 (TC-AR-ROLE-006-001, TC-API-QRY-005-003 and TC-SEC-API-029-203, G5): SPEC-060 AR-ROLE-006 / AR-ROLE-007 (only an
// active Administrator holding role_assignment.manage reads the Role Assignments), SPEC-110 §24 / §24.1 (the order of the
// refusals), §48 (UCR-110-024), §12 API-QRY-005 (the signed cursor), §55 (no Email, display name or Internal ID) and SPEC-140
// SEC-AZ-009 / SEC-AZ-010 / SEC-AUTH-014 / SEC-AUTH-015 for API-ADM-ROL-001, on createApp with a recording Role Assignment
// store (no database). Written before the route exists, so each case fails until PR-L2-4a C4. Every refusal asserts the
// store was not read (TST-GEN-002). Synthetic data only.

const rigWithRows = (rows: RoleAssignmentRowLike[], options: RoleAssignmentRigOptions = {}) =>
  roleAssignmentRig({ store: createRecordingRoleAssignmentStore(rows), ...options });
const POSITION = { sortKey: sortKeyOf("2026-12-01T00:00:02.000Z"), roleAssignmentRef: ref(0x702) };
const OTHER_KEY = syntheticCursorKey(21, 1);

describe("TC-AR-ROLE-006-001 only an active Administrator with role_assignment.manage reads the list; every other caller is refused before the store is read (AR-ROLE-006, AR-ROLE-007, SEC-AZ-009, SEC-AZ-010, SPEC-110 §24, TST-AUTH-002)", () => {
  it("TC-AR-ROLE-006-001 (a) no token and a bad token are 401 AUTHENTICATION_REQUIRED, and neither reads the Principal source or the store", async () => {
    const r = rigWithRows(threeAssignments());
    const none = await r.listRoles("", {});
    expect(none.status).toBe(401);
    expect((await errorOf(none)).code).toBe("AUTHENTICATION_REQUIRED");
    const bad = await r.listRoles("", { Authorization: "Bearer e30.e30.YmFk" });
    expect(bad.status).toBe(401);
    expect(r.roles.listCalls).toEqual([]);
    expect(r.principalReads()).toBe(0);
  });

  it("TC-AR-ROLE-006-001 (b) an Administrator whose Email is not verified is 403 EMAIL_VERIFICATION_REQUIRED (the Email check is step 3, before the Role), and the store is not read", async () => {
    const r = rigWithRows(threeAssignments(), {
      principal: () => rolePrincipal("admin_unverified"),
    });
    const res = await r.listRoles();
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(r.roles.listCalls).toEqual([]);
  });

  it("TC-AR-ROLE-006-001 (c) a verified Authenticated User with no Role and a Staff-only Principal (ADMINISTRATOR is not inherited the other way, AR-ROLE-012) are 403 AUTHORIZATION_DENIED, details null, retryable false, no data, the store is not read, and one CAPABILITY_DENIED event and one authorization fail-closed event are written", async () => {
    for (const kind of ["no_role", "staff_only"] as const) {
      const r = rigWithRows(threeAssignments(), { principal: () => rolePrincipal(kind) });
      const res = await r.listRoles();
      expect(res.status, kind).toBe(403);
      const text = await res.text();
      const body = JSON.parse(text) as {
        data?: unknown;
        error: { code: string; details: unknown; retryable: boolean };
      };
      expect(body.error, kind).toMatchObject({
        code: "AUTHORIZATION_DENIED",
        details: null,
        retryable: false,
      });
      expect(body, kind).not.toHaveProperty("data");
      expect(text, kind).not.toContain(ref(0x701));
      expect(r.roles.listCalls, kind).toEqual([]);
      expect(capabilityDenials(r.records), kind).toHaveLength(1);
      expect(failClosedOf(r.records), kind).toEqual([
        { control_category: "authorization", error_code: "AUTHORIZATION_DENIED" },
      ]);
    }
  });

  it("TC-AR-ROLE-006-001 (d) a verified Principal with no Business Profile is 403 AUTHORIZATION_DENIED even with an Administrator row, and the store is not read", async () => {
    const r = rigWithRows(threeAssignments(), {
      principal: () => rolePrincipal("admin_no_profile"),
    });
    const res = await r.listRoles();
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
    expect(r.roles.listCalls).toEqual([]);
  });

  it("TC-AR-ROLE-006-001 (e) the Capability is judged before the query and the cursor: a caller without it gets 403 for a bad query, an unknown parameter, a forged cursor and a good cursor alike (never 400), and the store is not read", async () => {
    const good = issueRoleCursor(POSITION);
    for (const kind of ["no_role", "staff_only"] as const)
      for (const query of [
        "?limit=0",
        "?foo=1",
        "?role=CUSTOMER",
        "?cursor=forged",
        `?cursor=${good}`,
        `?role=STAFF&cursor=${good}`,
        "?sort=granted_at",
      ]) {
        const r = rigWithRows(threeAssignments(), { principal: () => rolePrincipal(kind) });
        const res = await r.listRoles(query);
        expect(res.status, `${kind} ${query}`).toBe(403);
        expect((await errorOf(res)).code, `${kind} ${query}`).toBe("AUTHORIZATION_DENIED");
        expect(r.roles.listCalls, `${kind} ${query}`).toEqual([]);
      }
  });

  it("TC-AR-ROLE-006-001 (f) an active Administrator is allowed: no CAPABILITY_DENIED and no fail-closed event, one successful decision event, and the store is read once", async () => {
    for (const kind of ["admin", "admin_and_staff"] as const) {
      const r = rigWithRows(threeAssignments(), { principal: () => rolePrincipal(kind) });
      const res = await r.listRoles();
      expect(res.status, kind).toBe(200);
      expect(capabilityDenials(r.records), kind).toEqual([]);
      expect(failClosedOf(r.records), kind).toEqual([]);
      expect(
        r.records.filter((record) => record.event_name === "authorization.decision.completed"),
        kind,
      ).toHaveLength(1);
      expect(r.roles.listCalls, kind).toHaveLength(1);
    }
  });

  it("TC-AR-ROLE-006-001 (g) the Role is evaluated on every request from the Principal source, never remembered: after the Administrator Role is revoked the next request is 403 and the store is not read again (AR-ROLE-005, AR-ROLE-010, INV-010-08)", async () => {
    let kind: RolePrincipalKind = "admin";
    const r = rigWithRows(threeAssignments(), { principal: () => rolePrincipal(kind) });
    expect((await r.listRoles()).status).toBe(200);
    expect(r.roles.listCalls).toHaveLength(1);
    kind = "staff_only";
    const after = await r.listRoles();
    expect(after.status).toBe(403);
    expect((await errorOf(after)).code).toBe("AUTHORIZATION_DENIED");
    expect(r.roles.listCalls).toHaveLength(1);
    expect(r.principalReads()).toBe(2);
    kind = "admin";
    expect((await r.listRoles()).status).toBe(200);
  });

  it("TC-AR-ROLE-006-001 (h) the refusals leave the list as it was: a refused request changes no row of the store and does not shift the answer to the next Administrator", async () => {
    const rows = threeAssignments();
    const store = createRecordingRoleAssignmentStore(rows);
    const refused = roleAssignmentRig({ store, principal: () => rolePrincipal("staff_only") });
    await refused.listRoles();
    const allowed = roleAssignmentRig({ store });
    const res = await allowed.listRoles();
    expect(res.status).toBe(200);
    expect(
      (await res.json()).data.items.map(
        (item: { role_assignment_ref: string }) => item.role_assignment_ref,
      ),
    ).toEqual([ref(0x703), ref(0x702), ref(0x701)]);
    expect(store.listCalls).toHaveLength(1);
  });
});

const forgedBody = async (res: Response) => {
  expect(res.status).toBe(400);
  const text = await res.text();
  const body = JSON.parse(text) as {
    data?: unknown;
    error: { code: string; retryable: boolean; details: unknown };
  };
  expect(body.error).toMatchObject({ code: "VALIDATION_FAILED", retryable: false, details: null });
  expect(body).not.toHaveProperty("data");
  expect(text).not.toContain('"items"');
  return text;
};
const tuple = z.tuple([z.string().regex(MICRO_UTC)]);
const asOperation = (
  operationId: string,
  keys: z.ZodType<readonly (string | number | null)[]>,
  key: unknown[],
  binding = roleListBinding(),
) =>
  defineListCursor({ operationId, keys }).encode(
    LIST_KEY,
    { keys: key as never, publicRef: POSITION.roleAssignmentRef },
    binding,
  );

describe("TC-API-QRY-005-003 a cursor of API-ADM-ROL-001 is signed for this Operation, this filter and this key only; every forgery is 400 VALIDATION_FAILED and never a first page (SPEC-110 §12 API-QRY-004 / API-QRY-005, §48.3, Acceptance 48, INF-SEC-007)", () => {
  it("TC-API-QRY-005-003 (a) a token with one character of the MAC changed, a payload changed, the tail cut off, the MAC alone, a non-canonical base64url form, padding, `+` or `/`, the standard alphabet or text that is not base64url is 400 with the store not read and the token not echoed", async () => {
    const token = issueRoleCursor(POSITION);
    const flip = (index: number) =>
      token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
    const bytes = Buffer.from(token, "base64url");
    const payload = bytes.subarray(32).toString("utf8");
    const changedPayload = Buffer.concat([
      bytes.subarray(0, 32),
      Buffer.from(payload.replace(ref(0x702), ref(0x703)), "utf8"),
    ]).toString("base64url");
    expect(Buffer.from(changedPayload, "base64url").subarray(32).toString("utf8")).not.toBe(
      payload,
    );
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alternates = [...alphabet]
      .map((char) => token.slice(0, -1) + char)
      .filter((spelling) => spelling !== token && Buffer.from(spelling, "base64url").equals(bytes));
    expect(alternates.length, "a non-canonical spelling of the same bytes exists").toBeGreaterThan(
      0,
    );
    const forged: [string, string][] = [
      ["MAC first character", flip(0)],
      ["MAC middle character", flip(20)],
      ["payload changed", changedPayload],
      ["tail cut by 1", token.slice(0, -1)],
      ["tail cut by 8", token.slice(0, -8)],
      ["only the MAC", Buffer.from(bytes.subarray(0, 32)).toString("base64url")],
      ["non-canonical spelling", alternates[0] as string],
      ["padding", `${token}=`],
      ["plus", `${token.slice(0, 40)}+${token.slice(41)}`],
      ["slash", `${token.slice(0, 40)}/${token.slice(41)}`],
      ["standard alphabet", bytes.toString("base64")],
      ["not base64url", "not a cursor!"],
    ];
    for (const [label, value] of forged) {
      const r = rigWithRows(threeAssignments());
      const text = await forgedBody(await r.listRoles(`?cursor=${encodeURIComponent(value)}`));
      expect(text, label).not.toContain(value);
      expect(r.roles.listCalls, label).toEqual([]);
    }
  });

  it("TC-API-QRY-005-003 (b) a cursor signed with another key (same version), with an older key version, for another Operation (the owner Order list, the Admin Order list, the grant), with an extra binding key, or with a Profile scope in the binding is 400 and the store is not read; the good cursor of the same position is the control", async () => {
    const v2 = syntheticCursorKey(13, 2);
    const control = issueRoleCursor(POSITION, {}, v2);
    const r0 = rigWithRows(threeAssignments(), { cursorKey: v2 });
    expect((await r0.listRoles(`?cursor=${control}`)).status).toBe(200);
    expect(r0.roles.listCalls[0]?.page.after).toEqual({
      grantedAt: POSITION.sortKey,
      roleAssignmentRef: POSITION.roleAssignmentRef,
    });
    const position = {
      keys: [POSITION.sortKey] as [string],
      publicRef: POSITION.roleAssignmentRef,
    };
    const operation = defineListCursor({ operationId: "API-ADM-ROL-001", keys: tuple });
    const forged = (operationId: string, key = v2, binding: Record<string, string> = {}) =>
      defineListCursor({ operationId, keys: tuple }).encode(key, position, binding);
    const cases: [string, string][] = [
      ["another key, same version", issueRoleCursor(POSITION, {}, syntheticCursorKey(21, 2))],
      ["older key version (1, same bytes)", issueRoleCursor(POSITION, {}, LIST_KEY)],
      ["older key version (1, other bytes)", issueRoleCursor(POSITION, {}, OTHER_KEY)],
      ["the owner Order list", forged("API-ORD-001")],
      ["the Admin Order list", forged("API-ADM-ORD-001")],
      ["the grant", forged("API-ADM-ROL-002")],
      ["an extra binding key", operation.encode(v2, position, { state: "ACTIVE" })],
      [
        "a Profile scope in the binding",
        operation.encode(v2, position, { profile_ref: ADMIN_PROFILE_REF }),
      ],
    ];
    for (const [label, token] of cases) {
      const r = rigWithRows(threeAssignments(), { cursorKey: v2 });
      await forgedBody(await r.listRoles(`?cursor=${token}`));
      expect(r.roles.listCalls, label).toEqual([]);
    }
    // The key of the app is the one that decides: a version-1 cursor is good for a version-1 app.
    const v1 = rigWithRows(threeAssignments());
    expect((await v1.listRoles(`?cursor=${issueRoleCursor(POSITION)}`)).status).toBe(200);
  });

  it("TC-API-QRY-005-003 (c) a cursor is bound to the normalized filter (the canonical UTC instant of six fractional digits for the two dates, plan v1.2 F-1): every other value of role, state, target Profile, granted_from or granted_to, an added filter and a dropped one are 400 and the store is not read", async () => {
    const filters: Record<string, string>[] = [
      { role: "STAFF" },
      { state: "ACTIVE" },
      { target_profile_ref: ref(0x8ab) },
      { granted_from: "2026-12-01T00:00:00.000000Z" },
      { granted_to: "2026-12-01T00:00:09.000000Z" },
      { role: "STAFF", state: "REVOKED", target_profile_ref: ref(0x8ab) },
    ];
    const queryOf = (filter: Record<string, string>, token: string) =>
      `?${Object.entries({ ...filter, cursor: token })
        .map(([name, value]) => `${name}=${value}`)
        .join("&")}`;
    for (const filter of filters) {
      const token = issueRoleCursor(POSITION, filter);
      const control = rigWithRows(threeAssignments());
      expect((await control.listRoles(queryOf(filter, token))).status, JSON.stringify(filter)).toBe(
        200,
      );
      const changed: Record<string, string>[] = [
        {},
        ...Object.keys(filter).map((name) => {
          const { [name]: _dropped, ...rest } = filter;
          return rest;
        }),
        { ...filter, role: filter.role === "STAFF" ? "ADMINISTRATOR" : "STAFF" },
        { ...filter, state: filter.state === "ACTIVE" ? "REVOKED" : "ACTIVE" },
        { ...filter, target_profile_ref: ref(0x8ac) },
        { ...filter, granted_from: "2026-12-01T00:00:01.000000Z" },
        { ...filter, granted_to: "2026-12-01T00:00:08.000000Z" },
      ].filter((candidate) => JSON.stringify(candidate) !== JSON.stringify(filter));
      for (const other of changed) {
        const r = rigWithRows(threeAssignments());
        await forgedBody(await r.listRoles(queryOf(other, token)));
        expect(r.roles.listCalls, `${JSON.stringify(filter)} -> ${JSON.stringify(other)}`).toEqual(
          [],
        );
      }
    }
  });

  it("TC-API-QRY-005-003 (c2) the binding of the two dates is the canonical instant (granted_from rounded up, granted_to rounded down to the microsecond), so a cursor is good for every spelling of the same instant (whole seconds, 1 to 9 fractional digits) in every combination with the other filters, and is 400 with the store not read for another instant, whatever the spelling (plan v1.2 F-1, API-QRY-005, SEC-API-029)", async () => {
    const same: Record<string, string[]> = {
      granted_from: [
        "2026-12-01T00:00:00Z",
        "2026-12-01T00:00:00.0Z",
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000000Z",
        "2026-12-01T00:00:00.000000000Z",
        "2026-11-30T23:59:59.9999999Z",
      ],
      granted_to: [
        "2026-12-01T00:00:09Z",
        "2026-12-01T00:00:09.0Z",
        "2026-12-01T00:00:09.000Z",
        "2026-12-01T00:00:09.000000Z",
        "2026-12-01T00:00:09.0000009Z",
        "2026-12-01T00:00:09.000000999Z",
      ],
    };
    // [canonical value, spellings that are another instant]
    const other: Record<string, string[]> = {
      granted_from: [
        "2026-12-01T00:00:00.000001Z",
        "2026-12-01T00:00:00.0000001Z",
        "2026-12-01T00:00:01Z",
        "2026-11-30T23:59:59.999999Z",
        "2026-11-30T23:59:59.9999990Z",
      ],
      granted_to: [
        "2026-12-01T00:00:09.000001Z",
        "2026-12-01T00:00:08.999999Z",
        "2026-12-01T00:00:08.9999999Z",
        "2026-12-01T00:00:10Z",
      ],
    };
    const canonical = {
      granted_from: "2026-12-01T00:00:00.000000Z",
      granted_to: "2026-12-01T00:00:09.000000Z",
    };
    for (const name of ["granted_from", "granted_to"] as const) {
      const token = issueRoleCursor(POSITION, { role: "STAFF", [name]: canonical[name] });
      for (const spelling of same[name] ?? []) {
        const r = rigWithRows(threeAssignments());
        const res = await r.listRoles(`?role=STAFF&${name}=${spelling}&cursor=${token}`);
        expect(res.status, `${name}=${spelling}`).toBe(200);
        expect(r.roles.listCalls, `${name}=${spelling}`).toHaveLength(1);
        expect(r.roles.listCalls[0]?.filter, `${name}=${spelling}`).toEqual({
          role: "STAFF",
          [name === "granted_from" ? "grantedFrom" : "grantedTo"]: canonical[name],
        });
      }
      for (const spelling of other[name] ?? []) {
        const r = rigWithRows(threeAssignments());
        const text = await forgedBody(
          await r.listRoles(`?role=STAFF&${name}=${spelling}&cursor=${token}`),
        );
        expect(text, `${name}=${spelling}`).not.toContain(token);
        expect(r.roles.listCalls, `${name}=${spelling}`).toEqual([]);
      }
    }
    // Both dates together, each spelled differently from the instant the cursor was issued for.
    const both = issueRoleCursor(POSITION, canonical);
    const r = rigWithRows(threeAssignments());
    const res = await r.listRoles(
      `?granted_from=2026-12-01T00:00:00Z&granted_to=2026-12-01T00:00:09.0000009Z&cursor=${both}`,
    );
    expect(res.status).toBe(200);
    // A cursor for a bound and a request that sends none, or the other bound only, is another filter.
    const dropped = rigWithRows(threeAssignments());
    await forgedBody(await dropped.listRoles(`?granted_from=2026-12-01T00:00:00Z&cursor=${both}`));
    expect(dropped.roles.listCalls).toEqual([]);
  });

  it("TC-API-QRY-005-003 (c3) a bound in year 0000 or one that rounds up into year 10000 is an ordinary bound (UCR-110-025 item 5; plan v1.8 replaces v1.3 F-4): without a cursor it is 200 with the canonical value in the store; a cursor bound to another filter is still 400 with it, never a first page, the token not echoed and the store not read; a cursor bound to the canonical 10000-01-01T00:00:00.000000Z or 0000-01-01T00:00:00.000000Z is good for every spelling that rounds to it and 400 for the neighbouring instant (API-QRY-005)", async () => {
    for (const [query, filter] of [
      ["?granted_from=0000-01-01T00:00:00Z", { grantedFrom: "0000-01-01T00:00:00.000000Z" }],
      ["?granted_to=0000-01-01T00:00:00Z", { grantedTo: "0000-01-01T00:00:00.000000Z" }],
      [
        "?granted_from=9999-12-31T23:59:59.9999999Z",
        { grantedFrom: "10000-01-01T00:00:00.000000Z" },
      ],
    ] as const) {
      const r = rigWithRows(threeAssignments());
      expect((await r.listRoles(query)).status, query).toBe(200);
      expect(
        r.roles.listCalls.map((call) => call.filter),
        query,
      ).toEqual([filter]);
    }
    const token = issueRoleCursor(POSITION, { granted_to: "9999-12-31T23:59:59.999999Z" });
    for (const query of [
      `?granted_from=9999-12-31T23:59:59.9999999Z&cursor=${token}`,
      `?granted_to=0000-01-01T00:00:00Z&cursor=${token}`,
    ]) {
      const r = rigWithRows(threeAssignments());
      const text = await forgedBody(await r.listRoles(query));
      expect(text, query).not.toContain(token);
      expect(r.roles.listCalls, query).toEqual([]);
    }
    const edge = rigWithRows(threeAssignments());
    const res = await edge.listRoles(`?granted_to=9999-12-31T23:59:59.9999999Z&cursor=${token}`);
    expect(res.status).toBe(200);
    expect(edge.roles.listCalls[0]?.filter).toEqual({ grantedTo: "9999-12-31T23:59:59.999999Z" });
    const carried = issueRoleCursor(POSITION, { granted_from: "10000-01-01T00:00:00.000000Z" });
    for (const sent of ["9999-12-31T23:59:59.9999991Z", "9999-12-31T23:59:59.9999999Z"]) {
      const r = rigWithRows(threeAssignments());
      expect((await r.listRoles(`?granted_from=${sent}&cursor=${carried}`)).status, sent).toBe(200);
    }
    const before = rigWithRows(threeAssignments());
    await forgedBody(
      await before.listRoles(`?granted_from=9999-12-31T23:59:59.999999Z&cursor=${carried}`),
    );
    expect(before.roles.listCalls).toEqual([]);
    const yearZero = issueRoleCursor(POSITION, { granted_to: "0000-01-01T00:00:00.000000Z" });
    const zero = rigWithRows(threeAssignments());
    expect(
      (await zero.listRoles(`?granted_to=0000-01-01T00:00:00.0000009Z&cursor=${yearZero}`)).status,
    ).toBe(200);
    const after = rigWithRows(threeAssignments());
    await forgedBody(
      await after.listRoles(`?granted_to=0000-01-01T00:00:00.000001Z&cursor=${yearZero}`),
    );
    expect(after.roles.listCalls).toEqual([]);
    const both = rigWithRows(threeAssignments());
    expect(
      (
        await both.listRoles(
          "?granted_from=0001-01-01T00:00:00Z&granted_to=9999-12-31T23:59:59.999999Z",
        )
      ).status,
    ).toBe(200);
  });

  it("TC-API-QRY-005-003 (d) a cursor signed with the right key, Operation and filter whose sort key is not a microsecond UTC instant (milliseconds only, nanoseconds, an offset, free text, a number, null, two keys, none) is 400 and the store is not read; a non-canonical reference cannot be signed", async () => {
    const one = z.tuple([z.string()]);
    const cases: [string, string][] = [
      ["milliseconds only", asOperation("API-ADM-ROL-001", one, ["2026-12-01T00:00:02.000Z"])],
      ["nanoseconds", asOperation("API-ADM-ROL-001", one, ["2026-12-01T00:00:02.000000000Z"])],
      ["an offset", asOperation("API-ADM-ROL-001", one, ["2026-12-01T09:00:02.000000+09:00"])],
      ["free text", asOperation("API-ADM-ROL-001", one, ["x"])],
      ["a numeric key", asOperation("API-ADM-ROL-001", z.tuple([z.number()]), [1796083202000])],
      ["null", asOperation("API-ADM-ROL-001", z.tuple([z.null()]), [null])],
      [
        "two keys",
        asOperation("API-ADM-ROL-001", z.tuple([z.string(), z.string()]), [POSITION.sortKey, "x"]),
      ],
      ["no key", asOperation("API-ADM-ROL-001", z.tuple([]), [])],
    ];
    for (const [label, token] of cases) {
      const r = rigWithRows(threeAssignments());
      await forgedBody(await r.listRoles(`?cursor=${token}`));
      expect(r.roles.listCalls, label).toEqual([]);
    }
    expect(() =>
      defineListCursor({ operationId: "API-ADM-ROL-001", keys: tuple }).encode(
        LIST_KEY,
        { keys: [POSITION.sortKey], publicRef: ref(0x7ab).toUpperCase() },
        roleListBinding(),
      ),
    ).toThrow();
  });

  it("TC-API-QRY-005-003 (e) none of the 400 answers is a first page: the body has no items or page and the store is never asked, whatever the cause", async () => {
    for (const token of [
      issueRoleCursor(POSITION, {}, OTHER_KEY),
      issueRoleCursor(POSITION).slice(0, -8),
      issueRoleCursor(POSITION, { role: "STAFF" }),
      asOperation("API-ADM-ORD-001", tuple, [POSITION.sortKey]),
    ]) {
      const r = rigWithRows(threeAssignments());
      await forgedBody(await r.listRoles(`?limit=2&cursor=${token}`));
      expect(r.roles.listCalls).toEqual([]);
    }
  });
});

describe("TC-SEC-API-029-203 the 200 body of API-ADM-ROL-001 shows the eight keys of the summary and nothing that identifies a person or the database (SPEC-110 §48, §55, SPEC-130 §38.1, SEC-API-029)", () => {
  it("TC-SEC-API-029-203 the key set is the schema's (the page, `page`, the item eight keys), no value is a number, no string is an Email or looks like a Stripe ID, and the Principal's Auth Subject, display name and the target's numeric id are not in the body", async () => {
    const rows = [
      assignmentRow(1, { role: "ADMINISTRATOR", grantedByProfileRef: null }),
      assignmentRow(2),
      assignmentRow(3, {
        state: "REVOKED",
        revokedAt: "2026-12-04T00:00:00.000Z",
        revokedByProfileRef: ref(0x901),
      }),
    ];
    const r = rigWithRows(rows);
    const res = await r.listRoles("?limit=3");
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { data: Record<string, unknown>; meta: unknown };
    expect(Object.keys(body.data).sort()).toEqual(["items", "page"]);
    expect(Object.keys(body.data.page as object).sort()).toEqual(["has_more", "next_cursor"]);
    const items = body.data.items as Record<string, unknown>[];
    expect(items).toHaveLength(3);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(SUMMARY_KEYS);
    const numbers: string[] = [];
    const strings: string[] = [];
    const keys: string[] = [];
    const walk = (value: unknown, key: string) => {
      if (typeof value === "number") numbers.push(key);
      else if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) for (const entry of value) walk(entry, key);
      else if (value && typeof value === "object")
        for (const [k, v] of Object.entries(value)) {
          keys.push(k);
          walk(v, k);
        }
    };
    walk(body.data, "data");
    expect(numbers).toEqual([]);
    for (const value of strings) {
      expect(value, value).not.toContain("@");
      expect(value, value).not.toMatch(/^(cs|pi|ch|re|evt|cus|sub|in)_/);
    }
    for (const key of keys)
      expect(key, key).not.toMatch(
        /(^|_)(email|name|display_name|auth_subject|subject|id|ids|address)$|^(id|profile_id|customer_profile_id)$/,
      );
    expect(text).not.toContain("email");
    expect(text).not.toContain("display_name");
    expect(text).not.toContain("auth_subject");
  });
});
