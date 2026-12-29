import { describe, expect, it } from "vitest";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
} from "../harness/api/audit-write-failure-metrics.ts";
import {
  auditWriteFailures,
  COUNTERS,
  createRecordingEntrySalesStore,
  DETAIL_KEYS,
  denialOf,
  detailData,
  type EntryOfferingRowLike,
  type EntrySalesRigOptions,
  entrySalesRig,
  expectedUpdateClaim,
  issueSalesCursor,
  KEY,
  LIST_ITEM_KEYS,
  listItemData,
  OFFERING_REF,
  OTHER_KEY,
  offeringRow,
  openSalesCursor,
  PROFILE_REF,
  ref,
  resourceLimit,
  rolePrincipal,
  type SalesUpdateResultLike,
} from "../harness/api/entry-sales-rig.ts";
import { issueRoleCursor } from "../harness/api/role-assignment-rig.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L2-6 C1 (TC-API-ADM-ENT-SALES-003-004 .. 007, TC-API-ADM-ENT-SALES-001-001, TC-API-ADM-ENT-SALES-002-001, TC-RLM-004-299,
// TC-OBS-AUD-012-003 / 004, G4): the HTTP contract of API-ADM-ENT-SALES-001 (list), 002 (detail) and 003 (PATCH), SPEC-110 §48.1
// (UCR-110-028), §18.1 / §21 / §24 / §24.1 / §50 / §51 / §56.1, API-IDM-005 / 011, API-RLC-007, SEC-ABU-013 / 029, SPEC-160 §36.3 /
// §37 (UCR-160-008) on createApp with a stub Principal source and a recording Offering store (tests/harness/api/entry-sales-rig.ts:
// the store contract is declared there, not imported), the in-memory rate limit and no database. The real-PostgreSQL proof of the
// same table is tests/db/l2-6-entry-sales-api.test.ts; this file fixes what the route and the service decide from what the store
// reports, and that they never reach a store function the table forbids (TST-GEN-002). Written before the routes exist: the paths
// are 404 (or 503) until PR-L2-6 C4. Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Envelope = {
  data?: Record<string, unknown>;
  meta?: { request_id: string };
  error?: { code: string; request_id: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
const rigOf = (options: EntrySalesRigOptions = {}) => entrySalesRig(options);
const PATCH_BODY = { sales_capacity: 50 } as const;
const later = (r: ReturnType<typeof rigOf>) => r.trs.store.advance(11_000);

describe("TC-API-ADM-ENT-SALES-003-004 the order of the checks of PATCH: caller, body, path, Stage 3, Idempotency-Key, store (SPEC-110 §24, §24.1, API-IDM-011, plan D-4)", () => {
  it("TC-API-ADM-ENT-SALES-003-004 (a) no token is 401, an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED and a Principal with no Business Profile is 403: the store is not reached and no Stage 3 counter is written", async () => {
    const none = rigOf();
    const unauth = await none.updateOffering(OFFERING_REF, PATCH_BODY, KEY, {
      Authorization: undefined,
    });
    expect(unauth.status).toBe(401);
    expect((await bodyOf(unauth)).error?.code).toBe("AUTHENTICATION_REQUIRED");
    expect(none.sales.sequence).toEqual([]);
    expect(none.principalReads()).toBe(0);
    for (const [kind, code] of [
      ["admin_unverified", "EMAIL_VERIFICATION_REQUIRED"],
      ["admin_no_profile", "AUTHORIZATION_DENIED"],
    ] as const) {
      const r = rigOf({ principal: () => rolePrincipal(kind) });
      const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
      expect(res.status, kind).toBe(403);
      expect((await bodyOf(res)).error?.code, kind).toBe(code);
      expect(r.sales.sequence, kind).toEqual([]);
      expect(r.stage3Keys(), kind).toEqual([]);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-004 (b) a Principal who lacks entry_sales.manage is 403 even with a malformed body, a bad path and a bad key: the guard comes before everything else; only the Capability denial audit may be written", async () => {
    const r = rigOf({ principal: () => rolePrincipal("staff_only") });
    const res = await r.updateRaw("not-a-uuid", "{x", "short", { "Content-Type": "text/plain" });
    expect(res.status).toBe(403);
    expect((await bodyOf(res)).error?.code).toBe("AUTHORIZATION_DENIED");
    expect(r.sales.sequence.filter((call) => call !== "denial")).toEqual([]);
    expect(r.stage3Keys()).toEqual([]);
  });

  it("TC-API-ADM-ENT-SALES-003-004 (c) a Content-Type that is missing or not JSON is 415 UNSUPPORTED_MEDIA_TYPE; a body that is not JSON, empty, or has a duplicate key is 400 MALFORMED_REQUEST; a Zod failure is 400 VALIDATION_FAILED (details null, no data): the store is not reached and no Stage 3 counter is written", async () => {
    const cases: [string, string, Record<string, string | undefined>, number, string][] = [
      ["no content type", "{}", { "Content-Type": undefined }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      ["text/plain", "{}", { "Content-Type": "text/plain" }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      ["not json", "{sales_capacity", {}, 400, "MALFORMED_REQUEST"],
      ["empty", "", {}, 400, "MALFORMED_REQUEST"],
      ["duplicate key", '{"sales_capacity":1,"sales_capacity":2}', {}, 400, "MALFORMED_REQUEST"],
      ["empty object", "{}", {}, 400, "VALIDATION_FAILED"],
      [
        "only expected_updated_at",
        '{"expected_updated_at":"2026-12-05T01:02:03.456Z"}',
        {},
        400,
        "VALIDATION_FAILED",
      ],
      ["held_quantity", '{"held_quantity":0}', {}, 400, "VALIDATION_FAILED"],
      ["unit_amount string", '{"unit_amount":"100"}', {}, 400, "VALIDATION_FAILED"],
      ["array", "[]", {}, 400, "VALIDATION_FAILED"],
    ];
    for (const [name, raw, headers, status, code] of cases) {
      const r = rigOf();
      const res = await r.updateRaw(OFFERING_REF, raw, KEY, headers);
      expect(res.status, name).toBe(status);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code, details: null });
      expect(body, name).not.toHaveProperty("data");
      expect(r.sales.sequence, name).toEqual([]);
      expect(r.stage3Keys(), name).toEqual([]);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-004 (d) a path that is not a UUID (or is nil or max) is 400 VALIDATION_FAILED before Stage 3 and the store; a bad body wins over a bad path", async () => {
    for (const path of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "12345",
    ]) {
      const r = rigOf();
      const res = await r.updateOffering(path, PATCH_BODY);
      expect(res.status, path).toBe(400);
      expect((await bodyOf(res)).error, path).toMatchObject({
        code: "VALIDATION_FAILED",
        details: null,
      });
      expect(r.sales.sequence, path).toEqual([]);
      expect(r.stage3Keys(), path).toEqual([]);
    }
    const both = rigOf();
    const res = await both.updateRaw("not-a-uuid", "{x");
    expect((await bodyOf(res)).error?.code).toBe("MALFORMED_REQUEST");
    expect(both.sales.sequence).toEqual([]);
  });

  it("TC-API-ADM-ENT-SALES-003-004 (e) the Idempotency-Key is required and 16 to 128 printable ASCII characters: a missing, short, long, non-ASCII or tab key is 400 VALIDATION_FAILED and the store is not reached; 16 and 128 characters are accepted", async () => {
    for (const [name, key] of [
      ["missing", null],
      ["15 characters", "a".repeat(15)],
      ["129 characters", "a".repeat(129)],
      ["non-ASCII", "é".repeat(16)],
      ["a tab", `${"a".repeat(15)}\t`],
      ["empty", ""],
    ] as const) {
      const r = rigOf();
      const res = await r.updateOffering(OFFERING_REF, PATCH_BODY, key);
      expect(res.status, name).toBe(400);
      expect((await bodyOf(res)).error, name).toMatchObject({
        code: "VALIDATION_FAILED",
        details: null,
      });
      expect(r.sales.sequence, name).toEqual([]);
    }
    for (const key of ["k".repeat(16), "k".repeat(128)]) {
      const r = rigOf();
      expect((await r.updateOffering(OFFERING_REF, PATCH_BODY, key)).status, `${key.length}`).toBe(
        200,
      );
    }
  });

  it("TC-API-ADM-ENT-SALES-003-004 (f) the Role is evaluated on every request, never remembered: after the Administrator Role is revoked the next request is 403 and the store is not reached again (AR-ROLE-005, AR-ROLE-016)", async () => {
    let kind: "admin" | "staff_only" = "admin";
    const r = rigOf({ principal: () => rolePrincipal(kind) });
    expect((await r.updateOffering(OFFERING_REF, PATCH_BODY)).status).toBe(200);
    later(r);
    kind = "staff_only";
    const after = await r.updateOffering(OFFERING_REF, PATCH_BODY, OTHER_KEY);
    expect(after.status).toBe(403);
    expect(r.sales.updateCalls).toHaveLength(1);
  });

  it("TC-API-ADM-ENT-SALES-003-004 (g) an app given no entryOfferingsAdmin dependency is 503 TEMPORARY_UNAVAILABLE (retryable, details null) for an Administrator: the Operation fails closed", async () => {
    const r = rigOf({ omitStore: true });
    const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
  });
});

describe("TC-API-ADM-ENT-SALES-003-005 PATCH answers what the store reports (SPEC-110 §21, §48.1, §50, §51, API-IDM-006, REL-DB-002, UCR-110-028)", () => {
  const status = async (result: SalesUpdateResultLike, options: EntrySalesRigOptions = {}) => {
    const r = rigOf(options);
    r.sales.setUpdate(result);
    const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
    return { r, res, body: await bodyOf(res) };
  };

  it("TC-API-ADM-ENT-SALES-003-005 (a) updated, noop and replay are 200 with the fourteen-key detail of the row the store returns and Cache-Control no-store", async () => {
    for (const kind of ["updated", "noop", "replay"] as const) {
      const row = offeringRow(1, { offeringRef: OFFERING_REF, salesCapacity: 50 });
      const { res, body } = await status({ status: kind, offering: row });
      expect(res.status, kind).toBe(200);
      expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
      expect(Object.keys(body.data ?? {}).sort(), kind).toEqual(DETAIL_KEYS);
      expect(body.data, kind).toEqual(detailData(row));
      expect(body.meta?.request_id, kind).toMatch(UUID);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-005 (b) reused is 409 IDEMPOTENCY_KEY_REUSED, stale is 409 STATE_CONFLICT, not_found is 404 RESOURCE_NOT_FOUND (details null, not retryable, no data)", async () => {
    for (const [result, http, code] of [
      [{ status: "reused" }, 409, "IDEMPOTENCY_KEY_REUSED"],
      [{ status: "stale" }, 409, "STATE_CONFLICT"],
      [{ status: "not_found" }, 404, "RESOURCE_NOT_FOUND"],
    ] as const) {
      const { res, body } = await status(result);
      expect(res.status, code).toBe(http);
      expect(body.error, code).toMatchObject({ code, details: null, retryable: false });
      expect(body, code).not.toHaveProperty("data");
    }
  });

  it("TC-API-ADM-ENT-SALES-003-005 (c) a rule violation of the period, the capacity or the currency is 422 DOMAIN_RULE_VIOLATION with details null and no data, never 400 and never 409", async () => {
    for (const rule of ["period", "capacity", "currency"] as const) {
      const { res, body } = await status({ status: "rule_violation", rule, counters: COUNTERS });
      expect(res.status, rule).toBe(422);
      expect(body.error, rule).toMatchObject({
        code: "DOMAIN_RULE_VIOLATION",
        details: null,
        retryable: false,
      });
      expect(body, rule).not.toHaveProperty("data");
    }
  });

  it("TC-API-ADM-ENT-SALES-003-005 (d) an unavailable database and an outcome that is not known are 503 DATABASE_TEMPORARY_FAILURE (retryable, details null, no data): never a success", async () => {
    for (const kind of ["unavailable", "commit_unknown"] as const) {
      const { res, body } = await status({ status: kind });
      expect(res.status, kind).toBe(503);
      expect(body.error, kind).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(body, kind).not.toHaveProperty("data");
    }
  });

  it("TC-API-ADM-ENT-SALES-003-005 (e) a store that throws is 500 INTERNAL_ERROR, SQLSTATE 57014 is 503, FP.DB.INSIDE_STATEMENT is 503, and a CHECK violation (23514) is 500 INTERNAL_ERROR, never 422 or 400 (SPEC-110 §50, G-2)", async () => {
    for (const [point, http, code] of [
      ["SALES.STORE_THROWS", 500, "INTERNAL_ERROR"],
      ["SALES.STATEMENT_TIMEOUT", 503, "DATABASE_TEMPORARY_FAILURE"],
      ["FP.DB.INSIDE_STATEMENT", 503, "DATABASE_TEMPORARY_FAILURE"],
      ["SALES.CHECK_VIOLATION", 500, "INTERNAL_ERROR"],
    ] as const) {
      const r = rigOf();
      r.sales.inject(point);
      const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
      expect(res.status, point).toBe(http);
      const body = await bodyOf(res);
      expect(body.error?.code, point).toBe(code);
      expect(body, point).not.toHaveProperty("data");
      expect(r.sales.denialCalls, point).toEqual([]);
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-006 the 200 body is the detail schema and nothing else (SPEC-110 §48.1, DEV-API-003)", () => {
  it("TC-API-ADM-ENT-SALES-003-006 the 200 carries exactly the fourteen keys, no Internal ID, no event_id, no created_at; unit_price is { amount, currency } with a decimal-text amount; the instants are milliseconds", async () => {
    const r = rigOf();
    const res = await r.updateOffering(OFFERING_REF, { name: " 合成 入場券 B " });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(Object.keys(body.data ?? {}).sort()).toEqual(DETAIL_KEYS);
    expect(body.data?.name).toBe("合成 入場券 B");
    expect(body.data?.unit_price).toEqual({ amount: "3000", currency: "JPY" });
    for (const key of ["id", "event_id", "created_at", "unit_amount", "currency"])
      expect(body.data, key).not.toHaveProperty(key);
    expect(JSON.stringify(body)).not.toMatch(/"(id|event_id)"/);
  });

  it("TC-API-ADM-ENT-SALES-003-006 a store row that does not fit the schema is 500 INTERNAL_ERROR with no data, whichever success the store reports: held + committed over the capacity, a period that is not increasing, an instant without milliseconds, an amount with a leading zero, a lower-case currency, an upper-case reference, a negative counter, a purchase limit of 0", async () => {
    const bad: Partial<EntryOfferingRowLike>[] = [
      { salesCapacity: 4 },
      { salesStartsAt: "2026-12-20T00:00:00.000Z", salesEndsAt: "2026-12-10T00:00:00.000Z" },
      { updatedAt: "2026-12-05T01:02:03Z" },
      { unitAmount: "03000" },
      { currency: "jpy" },
      { offeringRef: OFFERING_REF.toUpperCase() },
      { heldQuantity: -1 },
      { purchaseLimit: 0 },
    ];
    for (const kind of ["updated", "noop", "replay"] as const)
      for (const override of bad) {
        const r = rigOf();
        r.sales.setUpdate({
          status: kind,
          offering: offeringRow(1, { offeringRef: OFFERING_REF, ...override }),
        });
        const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
        expect(res.status, `${kind} ${JSON.stringify(override)}`).toBe(500);
        const body = await bodyOf(res);
        expect(body.error?.code).toBe("INTERNAL_ERROR");
        expect(body).not.toHaveProperty("data");
      }
  });

  it("TC-API-ADM-ENT-SALES-003-006 the store gets the claim, the Actor, the Offering, the validated changes (name trimmed, absent fields absent), expected_updated_at and the audit context; the Actor is the Principal's, whatever a header says", async () => {
    const r = rigOf();
    const validated = {
      name: "合成",
      description: null,
      unit_amount: 3500,
      currency: "JPY",
      sales_starts_at: "2026-12-10T00:00:00.000Z",
      sales_ends_at: "2026-12-20T00:00:00.000Z",
      sale_control_state: "SUSPENDED",
      sales_capacity: 50,
      purchase_limit: 3,
      checkin_opens_at: null,
      checkin_closes_at: "2026-12-20T09:00:00.000Z",
      expected_updated_at: "2026-12-05T01:02:03.456Z",
    };
    const res = await r.updateOffering(
      OFFERING_REF.toUpperCase(),
      { ...validated, name: "  合成  " },
      KEY,
      { "X-Profile-Ref": ref(0x999), "X-Role": "ADMINISTRATOR" },
    );
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(r.sales.updateCalls).toEqual([
      {
        claim: expectedUpdateClaim(OFFERING_REF, validated),
        actorProfileRef: PROFILE_REF,
        offeringRef: OFFERING_REF,
        changes: {
          name: "合成",
          description: null,
          unitAmount: 3500,
          currency: "JPY",
          salesStartsAt: "2026-12-10T00:00:00.000Z",
          salesEndsAt: "2026-12-20T00:00:00.000Z",
          saleControlState: "SUSPENDED",
          salesCapacity: 50,
          purchaseLimit: 3,
          checkinOpensAt: null,
          checkinClosesAt: "2026-12-20T09:00:00.000Z",
        },
        expectedUpdatedAt: "2026-12-05T01:02:03.456Z",
        audit: {
          requestId: body.meta?.request_id,
          operationExecutionId: expect.stringMatching(UUID),
        },
        respondable: expect.any(Function),
      },
    ]);
    expect(r.sales.denialCalls).toEqual([]);
  });
});

describe("TC-API-ADM-ENT-SALES-003-007 the request digest is of the validated request, so that the same meaning is the same request (API-IDM-005, API-IDM-006)", () => {
  const digestOf = async (offeringRef: string, body: unknown): Promise<string> => {
    const r = rigOf();
    expect((await r.updateOffering(offeringRef, body)).status).toBe(200);
    return Buffer.from(r.sales.updateCalls[0]?.claim.requestDigest ?? []).toString("hex");
  };

  it("TC-API-ADM-ENT-SALES-003-007 a different key order, spaces around the name and an upper-case path give the same digest; another value, another field, another Offering and expected_updated_at present or not give another one", async () => {
    const base = await digestOf(OFFERING_REF, { name: "合成", sales_capacity: 50 });
    expect(await digestOf(OFFERING_REF, { sales_capacity: 50, name: "合成" })).toBe(base);
    expect(await digestOf(OFFERING_REF, { name: "  合成 ", sales_capacity: 50 })).toBe(base);
    expect(await digestOf(OFFERING_REF.toUpperCase(), { name: "合成", sales_capacity: 50 })).toBe(
      base,
    );
    const others = [
      await digestOf(OFFERING_REF, { name: "合成", sales_capacity: 51 }),
      await digestOf(OFFERING_REF, { name: "合成2", sales_capacity: 50 }),
      await digestOf(OFFERING_REF, { name: "合成" }),
      await digestOf(ref(0x6a2), { name: "合成", sales_capacity: 50 }),
      await digestOf(OFFERING_REF, {
        name: "合成",
        sales_capacity: 50,
        expected_updated_at: "2026-12-05T01:02:03.456Z",
      }),
      await digestOf(OFFERING_REF, { name: "合成", sales_capacity: 50, description: null }),
    ];
    for (const other of others) expect(other).not.toBe(base);
    expect(new Set(others).size).toBe(others.length);
  });
});

describe("TC-API-ADM-ENT-SALES-001-001 the list: shape, filter, signed cursor, fail closed (SPEC-110 §48.1, §48.3.11, §12 API-QRY-004 / 005, REL-DB-009)", () => {
  const rows = [offeringRow(1), offeringRow(2, { saleControlState: "SUSPENDED" }), offeringRow(3)];
  const listRig = (options: EntrySalesRigOptions = {}) =>
    rigOf({ store: createRecordingEntrySalesStore(rows), ...options });
  type ListBody = {
    data: {
      items: Record<string, unknown>[];
      page: { next_cursor: string | null; has_more: boolean };
    };
  };

  it("TC-API-ADM-ENT-SALES-001-001 (a) the list is 200 with ten-key items, newest first, the counters included and no Internal ID; an empty store is a 200 with an empty list", async () => {
    const r = listRig();
    const res = await r.listOfferings();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as ListBody;
    expect(body.data.items.map((item) => item.offering_ref)).toEqual(
      [offeringRow(3), offeringRow(2), offeringRow(1)].map((row) => row.offeringRef),
    );
    for (const item of body.data.items) expect(Object.keys(item).sort()).toEqual(LIST_ITEM_KEYS);
    expect(body.data.items[0]).toEqual(listItemData(offeringRow(3)));
    expect(body.data.page).toEqual({ next_cursor: null, has_more: false });
    expect(r.sales.listCalls).toEqual([{ filter: {}, page: { after: undefined, limit: 30 } }]);
    const empty = rigOf({ store: createRecordingEntrySalesStore([]) });
    expect(((await (await empty.listOfferings()).json()) as ListBody).data).toEqual({
      items: [],
      page: { next_cursor: null, has_more: false },
    });
  });

  it("TC-API-ADM-ENT-SALES-001-001 (b) sale_control_state reaches the store as the filter; an unknown value, a sort and an unknown key are 400 VALIDATION_FAILED and the store is not read", async () => {
    const r = listRig();
    const res = await r.listOfferings("?sale_control_state=SUSPENDED");
    expect(res.status).toBe(200);
    expect(r.sales.listCalls[0]?.filter).toEqual({ saleControlState: "SUSPENDED" });
    expect(
      ((await res.json()) as ListBody).data.items.map((item) => item.sale_control_state),
    ).toEqual(["SUSPENDED"]);
    for (const query of [
      "?sale_control_state=OPEN",
      "?sort=name",
      "?offset=1",
      "?currency=JPY",
      "?limit=0",
      "?limit=101",
    ]) {
      const bad = listRig();
      const out = await bad.listOfferings(query);
      expect(out.status, query).toBe(400);
      expect(((await out.json()) as Envelope).error?.code, query).toBe("VALIDATION_FAILED");
      expect(bad.sales.sequence, query).toEqual([]);
    }
  });

  it("TC-API-ADM-ENT-SALES-001-001 (c) a page with more rows has a next_cursor that opens, with the same key and filter, to the last item's (created_at, offering_ref); the cursor is good for another limit", async () => {
    const r = listRig();
    const page = (await (await r.listOfferings("?limit=2")).json()) as ListBody;
    expect(page.data.page.has_more).toBe(true);
    const token = page.data.page.next_cursor as string;
    expect(openSalesCursor(token)).toEqual({
      sortKey: offeringRow(2).sortKey,
      offeringRef: offeringRow(2).offeringRef,
    });
    const next = await r.listOfferings(`?limit=5&cursor=${token}`);
    expect(next.status).toBe(200);
    expect(r.sales.listCalls.at(-1)?.page).toEqual({
      after: { createdAt: offeringRow(2).sortKey, offeringRef: offeringRow(2).offeringRef },
      limit: 5,
    });
  });

  it("TC-API-ADM-ENT-SALES-001-001 (d) a tampered cursor, a cursor of another filter, a dropped filter, another key and a cursor of another Operation are 400 VALIDATION_FAILED, the store is not read and the first page is not returned instead", async () => {
    const position = { sortKey: offeringRow(2).sortKey, offeringRef: offeringRow(2).offeringRef };
    const good = issueSalesCursor(position, { sale_control_state: "ENABLED" });
    expect(
      (await listRig().listOfferings(`?sale_control_state=ENABLED&cursor=${good}`)).status,
    ).toBe(200);
    const flipped = `${good.slice(0, -2)}${good.endsWith("AA") ? "BB" : "AA"}`;
    const foreign = issueSalesCursor(
      position,
      { sale_control_state: "ENABLED" },
      syntheticCursorKey(21, 7),
    );
    const otherOperation = issueRoleCursor({
      sortKey: position.sortKey,
      roleAssignmentRef: position.offeringRef,
    });
    for (const query of [
      `?sale_control_state=SUSPENDED&cursor=${good}`,
      `?cursor=${good}`,
      `?sale_control_state=ENABLED&cursor=${flipped}`,
      `?sale_control_state=ENABLED&cursor=${encodeURIComponent("not a cursor!")}`,
      `?sale_control_state=ENABLED&cursor=${foreign}`,
      `?cursor=${otherOperation}`,
    ]) {
      const r = listRig();
      const res = await r.listOfferings(query);
      expect(res.status, query).toBe(400);
      const body = (await res.json()) as Envelope;
      expect(body.error, query).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(JSON.stringify(body), query).not.toContain(good);
      expect(r.sales.sequence, query).toEqual([]);
    }
  });

  it("TC-API-ADM-ENT-SALES-001-001 (e) no cursor key is 503 and the store is not read; an unavailable store is 503 DATABASE_TEMPORARY_FAILURE (never an empty list); a throwing store is 500; a row that does not fit the item schema is 500 with no items; no dependency is 503", async () => {
    const noKey = listRig({ omitCursorKey: true });
    expect((await noKey.listOfferings()).status).toBe(503);
    expect(noKey.sales.sequence).toEqual([]);
    const unavailable = listRig();
    unavailable.sales.inject("FP.DB.INSIDE_STATEMENT");
    const res = await unavailable.listOfferings();
    expect(res.status).toBe(503);
    expect(((await res.json()) as Envelope).error?.code).toBe("DATABASE_TEMPORARY_FAILURE");
    const throws = listRig();
    throws.sales.inject("SALES.STORE_THROWS");
    expect((await throws.listOfferings()).status).toBe(500);
    const bad = listRig();
    bad.sales.setList({
      kind: "listed",
      offerings: [offeringRow(1, { salesCapacity: 1 })],
      hasMore: false,
    });
    const out = await bad.listOfferings();
    expect(out.status).toBe(500);
    expect(await out.json()).not.toHaveProperty("data");
    expect((await listRig({ omitStore: true }).listOfferings()).status).toBe(503);
  });
});

describe("TC-API-ADM-ENT-SALES-002-001 the detail: path, 404, 503, no query (SPEC-110 §48.1)", () => {
  it("TC-API-ADM-ENT-SALES-002-001 a stored Offering is 200 with the fourteen-key detail; the reference is lower-cased for the store; the query is not read", async () => {
    const row = offeringRow(1);
    const r = rigOf({ store: createRecordingEntrySalesStore([row]) });
    const res = await r.readOffering(row.offeringRef.toUpperCase(), "?foo=bar");
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toEqual(detailData(row));
    expect(r.sales.readCalls).toEqual([row.offeringRef]);
  });

  it("TC-API-ADM-ENT-SALES-002-001 a path that is not a UUID is 400 before the store; an unknown Offering is 404 RESOURCE_NOT_FOUND; an unavailable store is 503; a throwing store is 500; a row that does not fit the schema is 500; no dependency is 503", async () => {
    const bad = rigOf();
    expect((await bad.readOffering("not-a-uuid")).status).toBe(400);
    expect(bad.sales.sequence).toEqual([]);
    const missing = rigOf({ store: createRecordingEntrySalesStore([]) });
    const res = await missing.readOffering(OFFERING_REF);
    expect(res.status).toBe(404);
    expect((await bodyOf(res)).error).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    const down = rigOf();
    down.sales.inject("FP.DB.INSIDE_STATEMENT");
    expect((await down.readOffering(OFFERING_REF)).status).toBe(503);
    const throws = rigOf();
    throws.sales.inject("SALES.STORE_THROWS");
    expect((await throws.readOffering(OFFERING_REF)).status).toBe(500);
    const broken = rigOf();
    broken.sales.setRead({ kind: "found", offering: offeringRow(1, { currency: "jpy" }) });
    expect((await broken.readOffering(OFFERING_REF)).status).toBe(500);
    expect((await rigOf({ omitStore: true }).readOffering(OFFERING_REF)).status).toBe(503);
  });
});

describe("TC-RLM-004-299 Stage 3 of the real routes: the admin_mutation.resource counter is consumed after the authorization check, by the Offering of the path (SPEC-110 §24.1, §56.1, API-RLC-005, API-RLC-007, SEC-ABU-013, SEC-ABU-029, TST-RLM-004)", () => {
  it("TC-RLM-004-299 (a) a caller who may not manage Entry sales (Staff only, no Role) and a request with a bad body or path consume no counter: afterwards the Administrator still has the whole allowance", async () => {
    let kind: "staff_only" | "no_role" | "admin" = "staff_only";
    const r = rigOf({ principal: () => rolePrincipal(kind), overrides: resourceLimit(2) });
    for (const as of ["staff_only", "no_role"] as const) {
      kind = as;
      for (let i = 0; i < 3; i += 1) {
        later(r);
        expect(
          (await r.updateOffering(OFFERING_REF, PATCH_BODY, `synthetic-key-${as}-${i}-0000`))
            .status,
        ).toBe(403);
      }
    }
    kind = "admin";
    later(r);
    expect((await r.updateRaw(OFFERING_REF, "{x", "synthetic-key-bad-body-0000")).status).toBe(400);
    later(r);
    expect(
      (await r.updateOffering("not-a-uuid", PATCH_BODY, "synthetic-key-bad-path-0000")).status,
    ).toBe(400);
    expect(r.stage3Keys()).toEqual([]);
    expect(r.sales.mutations()).toBe(0);
    for (let i = 0; i < 2; i += 1) {
      later(r);
      expect(
        (await r.updateOffering(OFFERING_REF, PATCH_BODY, `synthetic-key-ok-${i}-000000000`))
          .status,
      ).toBe(200);
    }
    expect(r.stage3Keys()).not.toEqual([]);
  });

  it("TC-RLM-004-299 (b) a 404 after Stage 3 keeps its counter: with an allowance of 2 the third request for the same Offering is 429 RATE_LIMIT_EXCEEDED with Retry-After and does not reach the store; another Offering is not limited", async () => {
    const r = rigOf({ overrides: resourceLimit(2) });
    r.sales.setUpdate({ status: "not_found" });
    for (let i = 0; i < 2; i += 1) {
      later(r);
      expect(
        (await r.updateOffering(OFFERING_REF, PATCH_BODY, `synthetic-key-miss-${i}-00000000`))
          .status,
      ).toBe(404);
    }
    later(r);
    const third = await r.updateOffering(OFFERING_REF, PATCH_BODY, "synthetic-key-miss-2-00000000");
    expect(third.status).toBe(429);
    expect((await bodyOf(third)).error?.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(third.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(r.sales.updateCalls).toHaveLength(2);
    expect(r.sales.denialCalls).toEqual([]);
    later(r);
    r.sales.setUpdate(undefined);
    expect(
      (await r.updateOffering(ref(0x6a2), PATCH_BODY, "synthetic-key-other-0000000")).status,
    ).toBe(200);
    expect(r.sales.updateCalls).toHaveLength(3);
  });

  it("TC-RLM-004-299 (c) the list and the detail are self_read and do not use the PATCH counter (API-RLC-005): after the allowance of PATCH is spent they still answer 200", async () => {
    const r = rigOf({ overrides: resourceLimit(1) });
    later(r);
    expect(
      (await r.updateOffering(OFFERING_REF, PATCH_BODY, "synthetic-key-first-000000")).status,
    ).toBe(200);
    later(r);
    expect(
      (await r.updateOffering(OFFERING_REF, PATCH_BODY, "synthetic-key-second-00000")).status,
    ).toBe(429);
    later(r);
    expect((await r.listOfferings()).status).toBe(200);
    later(r);
    expect((await r.readOffering(OFFERING_REF)).status).toBe(200);
  });
});

describe("TC-OBS-AUD-012-003 the refusals of PATCH that are audited are exactly the 409 STATE_CONFLICT and the 422 DOMAIN_RULE_VIOLATION after the guard (SPEC-160 §37 UCR-160-008, OBS-AUD-012, §34, §36.3)", () => {
  it("TC-OBS-AUD-012-003 (a) a stale expected_updated_at writes one denial: reason STATE_CONFLICT, the Offering as the target, the Administrator as actor and effective role, no summary", async () => {
    const r = rigOf();
    r.sales.setUpdate({ status: "stale" });
    const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
    expect(res.status).toBe(409);
    expect(r.sales.denialCalls).toEqual([
      { ...denialOf("STATE_CONFLICT"), requestId: (await bodyOf(res)).error?.request_id },
    ]);
  });

  it("TC-OBS-AUD-012-003 (b) a period or currency violation writes one denial with reason DOMAIN_RULE_VIOLATION and no summary; a capacity violation writes the four counters with the requested capacity as the after value", async () => {
    for (const rule of ["period", "currency"] as const) {
      const r = rigOf();
      r.sales.setUpdate({ status: "rule_violation", rule, counters: COUNTERS });
      const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
      expect(res.status, rule).toBe(422);
      expect(r.sales.denialCalls, rule).toEqual([
        { ...denialOf("DOMAIN_RULE_VIOLATION"), requestId: (await bodyOf(res)).error?.request_id },
      ]);
    }
    const r = rigOf();
    r.sales.setUpdate({ status: "rule_violation", rule: "capacity", counters: COUNTERS });
    const res = await r.updateOffering(OFFERING_REF, { sales_capacity: 4 });
    expect(r.sales.denialCalls).toEqual([
      {
        ...denialOf("DOMAIN_RULE_VIOLATION", COUNTERS),
        requestId: (await bodyOf(res)).error?.request_id,
      },
    ]);
  });

  it("TC-OBS-AUD-012-003 (c) no denial is written for 400, 404, 429, 503, a reused key, a 500, a replay, a NOOP or a success: those are Application Log only (UCR-160-008 (3))", async () => {
    const results: SalesUpdateResultLike[] = [
      { status: "not_found" },
      { status: "reused" },
      { status: "unavailable" },
      { status: "commit_unknown" },
      { status: "replay", offering: offeringRow(1, { offeringRef: OFFERING_REF }) },
      { status: "noop", offering: offeringRow(1, { offeringRef: OFFERING_REF }) },
      { status: "updated", offering: offeringRow(1, { offeringRef: OFFERING_REF }) },
    ];
    for (const result of results) {
      const r = rigOf();
      r.sales.setUpdate(result);
      await r.updateOffering(OFFERING_REF, PATCH_BODY);
      expect(r.sales.denialCalls, result.status).toEqual([]);
    }
    const bad = rigOf();
    expect((await bad.updateRaw(OFFERING_REF, "{x")).status).toBe(400);
    const throws = rigOf();
    throws.sales.inject("SALES.STORE_THROWS");
    expect((await throws.updateOffering(OFFERING_REF, PATCH_BODY)).status).toBe(500);
    expect(bad.sales.denialCalls).toEqual([]);
    expect(throws.sales.denialCalls).toEqual([]);
  });
});

describe("TC-OBS-AUD-012-004 a denial audit that cannot be written does not change the answer of PATCH (SPEC-160 §36.3, TST-OBS-005)", () => {
  const faults = ["SALES.DENIAL_UNAVAILABLE", "SALES.DENIAL_THROWS", "FAILED_UNEXPECTED"] as const;
  for (const fault of faults)
    it(`TC-OBS-AUD-012-004 (${fault}) the 409 and the 422 keep their status, code and details null, try the denial once and log observability.audit.write_failed (ERROR) once`, async () => {
      for (const [result, http, code] of [
        [{ status: "stale" }, 409, "STATE_CONFLICT"],
        [
          { status: "rule_violation", rule: "capacity", counters: COUNTERS },
          422,
          "DOMAIN_RULE_VIOLATION",
        ],
      ] as const) {
        const r = rigOf();
        r.sales.setUpdate(result);
        if (fault === "FAILED_UNEXPECTED")
          r.sales.setDenial({ status: "failed", failure: "unexpected" });
        else r.sales.inject(fault);
        const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
        expect(res.status, code).toBe(http);
        expect((await bodyOf(res)).error, code).toMatchObject({ code, details: null });
        expect(r.sales.denialCalls, code).toHaveLength(1);
        const failures = auditWriteFailures(r.records);
        expect(failures, code).toHaveLength(1);
        expect(failures[0], code).toMatchObject({
          event_name: "observability.audit.write_failed",
          level: "ERROR",
        });
      }
    });
});

/** What a caller sees of an answer, without the request identifier. */
async function answerOf(res: Response) {
  const text = await res.text();
  const { request_id: _requestId, ...error } = (JSON.parse(text) as Envelope).error ?? {
    request_id: "",
  };
  return { status: res.status, error, retryAfter: res.headers.has("Retry-After"), text };
}
const visible = ({ text: _text, ...answer }: Awaited<ReturnType<typeof answerOf>>) => answer;

describe("TC-API-ADM-ENT-SALES-003-038 an update the store reports as audit_write_failed keeps the answer of the failure it replaces, and is logged and counted once (SPEC-160 §36.1 / §42, OBS-ALT-035, OBS-MET-001)", () => {
  const CASES = [
    {
      failure: "temporary",
      http: 503,
      code: "DATABASE_TEMPORARY_FAILURE",
      reason: "temporary_failure",
      log: { failure_class: "TEMPORARY_FAILURE" },
      /** The answer of the result this one replaces. */
      baseline: (r: ReturnType<typeof rigOf>) => r.sales.setUpdate({ status: "unavailable" }),
    },
    {
      failure: "unexpected",
      http: 500,
      code: "INTERNAL_ERROR",
      reason: "unexpected_error",
      log: { failure_class: null, error_code: "UNEXPECTED_INTERNAL_ERROR" },
      baseline: (r: ReturnType<typeof rigOf>) => r.sales.inject("SALES.STORE_THROWS"),
    },
  ] as const;

  for (const { failure, http, code, reason, log, baseline } of CASES)
    it(`TC-API-ADM-ENT-SALES-003-038 (${failure}) ${http} ${code} as before, one observability.audit.write_failed and one count ${reason}; a metric that throws and a missing metric change neither the answer nor the log`, async () => {
      const before = rigOf();
      baseline(before);
      const expected = visible(
        await answerOf(await before.updateOffering(OFFERING_REF, PATCH_BODY)),
      );
      expect(expected).toMatchObject({ status: http, error: { code } });

      for (const variant of ["counted", "metric_throws", "no_metric"] as const) {
        const metric = createRecordingAuditWriteFailureMetrics({
          throws: variant === "metric_throws",
        });
        const r = rigOf(variant === "no_metric" ? {} : { auditWriteFailures: metric });
        r.sales.setUpdate({ status: "audit_write_failed", failure });
        const answer = await answerOf(await r.updateOffering(OFFERING_REF, PATCH_BODY));
        expect(visible(answer), variant).toEqual(expected);
        const failures = auditWriteFailures(r.records);
        expect(failures, variant).toHaveLength(1);
        expect(failures[0], variant).toMatchObject({
          level: "ERROR",
          result: "FAILED",
          operation_id: "API-ADM-ENT-SALES-003",
          ...log,
        });
        expect(metric.calls, variant).toEqual(
          variant === "no_metric" ? [] : [{ operation: "API-ADM-ENT-SALES-003", reason }],
        );
        expect(r.sales.denialCalls, variant).toEqual([]);
        expect(answer.text, variant).not.toContain(METRIC_FAILURE_MARKER);
        expect(JSON.stringify(r.records), variant).not.toContain(METRIC_FAILURE_MARKER);
      }
    });

  it("TC-API-ADM-ENT-SALES-003-038 (other results) every other result of the store, a throw and a refusal whose denial is written are neither logged as write_failed nor counted", async () => {
    const offering = offeringRow(1, { offeringRef: OFFERING_REF });
    const results: SalesUpdateResultLike[] = [
      { status: "updated", offering },
      { status: "noop", offering },
      { status: "replay", offering },
      { status: "unavailable" },
      { status: "commit_unknown" },
      { status: "reused" },
      { status: "not_found" },
      { status: "stale" },
      { status: "rule_violation", rule: "capacity", counters: COUNTERS },
    ];
    const setups: ((r: ReturnType<typeof rigOf>) => void)[] = [
      ...results.map((result) => (r: ReturnType<typeof rigOf>) => r.sales.setUpdate(result)),
      (r) => r.sales.inject("SALES.STORE_THROWS"),
      (r) => r.sales.inject("SALES.CHECK_VIOLATION"),
    ];
    for (const [index, setup] of setups.entries()) {
      const metric = createRecordingAuditWriteFailureMetrics();
      const r = rigOf({ auditWriteFailures: metric });
      setup(r);
      await r.updateOffering(OFFERING_REF, PATCH_BODY);
      expect(r.sales.updateCalls, `case ${index}`).toHaveLength(1);
      expect(auditWriteFailures(r.records), `case ${index}`).toEqual([]);
      expect(metric.calls, `case ${index}`).toEqual([]);
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-039 a 409 / 422 denial Audit Event that cannot be written is counted once, and the answer and the one log are unchanged (SPEC-160 §36.3 / §42, OBS-AUD-012, TST-OBS-005)", () => {
  const REFUSALS = [
    [{ status: "stale" }, 409, "STATE_CONFLICT"],
    [
      { status: "rule_violation", rule: "capacity", counters: COUNTERS },
      422,
      "DOMAIN_RULE_VIOLATION",
    ],
    [
      { status: "rule_violation", rule: "period", counters: COUNTERS },
      422,
      "DOMAIN_RULE_VIOLATION",
    ],
  ] as const;
  const FAULTS = [
    ["SALES.DENIAL_UNAVAILABLE", "temporary_failure"],
    ["FAILED_UNEXPECTED", "unexpected_error"],
    ["SALES.DENIAL_THROWS", "unexpected_error"],
  ] as const;

  for (const [fault, reason] of FAULTS)
    it(`TC-API-ADM-ENT-SALES-003-039 (${fault}) counts ${reason} once with API-ADM-ENT-SALES-003; a metric that throws changes nothing`, async () => {
      for (const [result, http, code] of REFUSALS)
        for (const throws of [false, true]) {
          const label = `${code} ${"rule" in result ? result.rule : ""} throws=${throws}`;
          const metric = createRecordingAuditWriteFailureMetrics({ throws });
          const r = rigOf({ auditWriteFailures: metric });
          r.sales.setUpdate(result);
          if (fault === "FAILED_UNEXPECTED")
            r.sales.setDenial({ status: "failed", failure: "unexpected" });
          else r.sales.inject(fault);
          const answer = await answerOf(await r.updateOffering(OFFERING_REF, PATCH_BODY));
          expect(answer.status, label).toBe(http);
          expect(answer.error, label).toMatchObject({ code, details: null });
          expect(r.sales.denialCalls, label).toHaveLength(1);
          expect(auditWriteFailures(r.records), label).toHaveLength(1);
          expect(metric.calls, label).toEqual([{ operation: "API-ADM-ENT-SALES-003", reason }]);
          expect(answer.text, label).not.toContain(METRIC_FAILURE_MARKER);
          expect(JSON.stringify(r.records), label).not.toContain(METRIC_FAILURE_MARKER);
        }
    });

  it("TC-API-ADM-ENT-SALES-003-039 (written) a denial that is written is not counted", async () => {
    for (const [result, http] of REFUSALS) {
      const metric = createRecordingAuditWriteFailureMetrics();
      const r = rigOf({ auditWriteFailures: metric });
      r.sales.setUpdate(result);
      expect((await r.updateOffering(OFFERING_REF, PATCH_BODY)).status).toBe(http);
      expect(r.sales.denialCalls).toHaveLength(1);
      expect(metric.calls).toEqual([]);
    }
  });
});

// ---- TC-API-ADM-ENT-SALES-003-043 (plan v1.13, user decision J-10) -----------------------------------------------------

const AT = "2026-12-20T09:00:00.000Z";
const AT_PLUS_1 = "2026-12-20T09:00:00.001Z";
type Ends = [string, Partial<EntryOfferingRowLike>];
const SAME_SALES: Ends = ["a sales period with equal ends", { salesStartsAt: AT, salesEndsAt: AT }];
const SAME_CHECKIN: Ends = [
  "a check-in window with equal ends",
  { checkinOpensAt: AT, checkinClosesAt: AT },
];
const SAME_BOTH: Ends = [
  "both with equal ends",
  { salesStartsAt: AT, salesEndsAt: AT, checkinOpensAt: AT, checkinClosesAt: AT },
];
const REVERSED_SALES: Ends = [
  "a sales period reversed by one millisecond",
  { salesStartsAt: AT_PLUS_1, salesEndsAt: AT },
];
const REVERSED_CHECKIN: Ends = [
  "a check-in window reversed by one millisecond",
  { checkinOpensAt: AT_PLUS_1, checkinClosesAt: AT },
];
const rowWith = (overrides: Partial<EntryOfferingRowLike>) =>
  offeringRow(1, { offeringRef: OFFERING_REF, ...overrides });
const expectDefect = async (res: Response, label: string): Promise<void> => {
  expect(res.status, label).toBe(500);
  const body = await bodyOf(res);
  expect(body.error?.code, label).toBe("INTERNAL_ERROR");
  expect(body, label).not.toHaveProperty("data");
};

describe("TC-API-ADM-ENT-SALES-003-043 the three Operations answer equal ends of a period or a window, and only a reversal is 500 (SPEC-110 §10, §48.1, DEV-API-003, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-003-043 (a) the list with a sales period of equal ends is 200 with that item", async () => {
    const r = rigOf();
    const row = rowWith(SAME_SALES[1]);
    r.sales.setList({ kind: "listed", offerings: [row], hasMore: false });
    const res = await r.listOfferings();
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data?.items).toEqual([listItemData(row)]);
  });

  it("TC-API-ADM-ENT-SALES-003-043 (a) the list with a reversed sales period is 500", async () => {
    const r = rigOf();
    r.sales.setList({
      kind: "listed",
      offerings: [rowWith(REVERSED_SALES[1])],
      hasMore: false,
    });
    await expectDefect(await r.listOfferings(), REVERSED_SALES[0]);
  });

  it.each([SAME_SALES, SAME_CHECKIN, SAME_BOTH])(
    "TC-API-ADM-ENT-SALES-003-043 (b) the detail of %s is 200",
    async (label, overrides) => {
      const r = rigOf();
      const row = rowWith(overrides);
      r.sales.setRead({ kind: "found", offering: row });
      const res = await r.readOffering(OFFERING_REF);
      expect(res.status, label).toBe(200);
      expect((await bodyOf(res)).data, label).toEqual(detailData(row));
    },
  );

  it.each([REVERSED_SALES, REVERSED_CHECKIN])(
    "TC-API-ADM-ENT-SALES-003-043 (b) the detail of %s is 500",
    async (label, overrides) => {
      const r = rigOf();
      r.sales.setRead({ kind: "found", offering: rowWith(overrides) });
      await expectDefect(await r.readOffering(OFFERING_REF), label);
    },
  );

  it.each([SAME_SALES, SAME_CHECKIN])(
    "TC-API-ADM-ENT-SALES-003-043 (c) PATCH that the store reports with %s is 200 for updated, noop and replay",
    async (label, overrides) => {
      for (const status of ["updated", "noop", "replay"] as const) {
        const r = rigOf();
        const row = rowWith(overrides);
        r.sales.setUpdate({ status, offering: row });
        const res = await r.updateOffering(OFFERING_REF, PATCH_BODY);
        expect(res.status, `${status} ${label}`).toBe(200);
        expect((await bodyOf(res)).data, `${status} ${label}`).toEqual(detailData(row));
      }
    },
  );

  it("TC-API-ADM-ENT-SALES-003-043 (c) PATCH that the store reports with a reversed check-in window is 500 for updated, noop and replay, with no denial Audit Event", async () => {
    for (const status of ["updated", "noop", "replay"] as const) {
      const r = rigOf();
      r.sales.setUpdate({ status, offering: rowWith(REVERSED_CHECKIN[1]) });
      await expectDefect(await r.updateOffering(OFFERING_REF, PATCH_BODY), status);
      expect(r.sales.denialCalls, status).toEqual([]);
    }
  });
});
