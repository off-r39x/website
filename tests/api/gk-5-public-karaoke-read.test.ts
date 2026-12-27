// PR-GK-5 C1. TC-API-011-001 (G4): HTTP contract of API-PUB-006 / 007 / 008 / 009 (SPEC-110 §26.3,
// API-PUB-KRK-001..006, §27, with §26.1 API-PUB-READ-001 / 002 / 004 / 006) on createApp with the recording
// PublicContentStore (AppDependencies.publicContent) and the in-memory rate limit. No database: what the
// repository selects (the day range, the JST hour, the sale dates, the flags, the order) is TC-API-011-004 on a
// real PG17. Every refusal also asserts the store was not called (TST-GEN-002). Synthetic data only.
//
// In this release no Karaoke purchase Operation (API-PUR-KRK-001) is registered, so every Slot that is not HELD
// or SOLD is SALES_STOPPED whatever the sales period says, and available_count is 0 (§27, API-PUB-KRK-004 (3),
// UCR-110-004). The "registered" case is built on the public route builder with a registry that holds
// API-PUR-KRK-001 (createApp cannot register it). These expectations change by the specification when the
// route is registered (PR-L1-2g or later).
import { describe, expect, it } from "vitest";
import {
  BAD,
  BASE,
  createRecordingPublicContentStore,
  errorOf,
  GOOD,
  KARAOKE_DATE,
  KARAOKE_EMPTY_DATE,
  KARAOKE_MOUNTED_REQUEST_ID,
  KARAOKE_OPERATIONS,
  KARAOKE_SALE_DATES,
  KARAOKE_SLOT_REFS,
  type KaraokeConfigurationRowFixture,
  type KaraokeSlotReason,
  type KaraokeSlotRowFixture,
  karaokeBucketDtos,
  karaokeConfigurationRow,
  karaokeSalesDto,
  karaokeSlotDetailDtoOf,
  karaokeSlotDtoOf,
  karaokeSlotDtos,
  karaokeSlotRows,
  NONPUBLIC_MARKER,
  publicReadRig,
  publicRoutesApp,
  registryWithKaraokePurchase,
  type StoreMethod,
  UNKNOWN_KARAOKE_SLOT_REF,
  WEB,
} from "../harness/api/public-read.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const completion = (records: Record<string, unknown>[]) =>
  records.filter((r) => r.event_name === "http.request.completed");

type Op = (typeof KARAOKE_OPERATIONS)[number];
const METHOD_OF: Record<Op["key"], StoreMethod> = {
  karaokeSales: "readKaraokeSales",
  karaokeBuckets: "listKaraokeDaySlots",
  karaokeSlots: "listKaraokeDaySlots",
  karaokeSlotDetail: "readKaraokeSlot",
};
const EXPECTED_DATA: Record<Op["key"], () => unknown> = {
  karaokeSales: () => karaokeSalesDto("SALES_STOPPED"),
  karaokeBuckets: () => ({ items: karaokeBucketDtos() }),
  karaokeSlots: () => ({ items: karaokeSlotDtos() }),
  karaokeSlotDetail: () => karaokeSlotDetailDtoOf(row(0), "SALES_STOPPED"),
};
const ROUTE_OF: Record<Op["key"], string> = {
  karaokeSales: `${BASE}/karaoke/sales`,
  karaokeBuckets: `${BASE}/karaoke/days/:date/buckets`,
  karaokeSlots: `${BASE}/karaoke/days/:date/slots`,
  karaokeSlotDetail: `${BASE}/karaoke/slots/:slot_ref`,
};
const SALES = `${BASE}/karaoke/sales`;
const buckets = (date: string) => `${BASE}/karaoke/days/${date}/buckets`;
const slots = (date: string) => `${BASE}/karaoke/days/${date}/slots`;
const detail = (ref: string) => `${BASE}/karaoke/slots/${ref}`;
const row = (index: number, overrides: Partial<KaraokeSlotRowFixture> = {}) =>
  ({ ...karaokeSlotRows()[index], ...overrides }) as KaraokeSlotRowFixture;
const config = (overrides: Partial<KaraokeConfigurationRowFixture> = {}) => ({
  ...karaokeConfigurationRow(),
  ...overrides,
});
type Rig = ReturnType<typeof publicReadRig>;

/** Sets the store so that each Karaoke read answers `configuration` with no Slot (or no such Slot). */
const withConfiguration = (r: Rig, configuration: KaraokeConfigurationRowFixture) =>
  r.store.set({
    karaokeSales: { status: "ok", configuration, saleDates: [], hasInvalidSlot: false },
    karaokeDaySlots: { status: "ok", configuration, hasUndatableSlot: false, items: [] },
    karaokeSlot: { status: "not_found", configuration },
  });

describe.each(KARAOKE_OPERATIONS)(
  "TC-API-011-001 $operationId $path (SPEC-110 §26.3, API-PUB-READ-001 / 006)",
  ({ key, operationId, path }) => {
    const method = METHOD_OF[key];

    it("200 with exactly { data, meta: { request_id } }, Cache-Control no-store and one call of its own store method", async () => {
      const r = publicReadRig();
      const res = await r.get(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        data: EXPECTED_DATA[key](),
        meta: { request_id: res.headers.get("X-Request-Id") },
      });
      expect(res.headers.get("X-Request-Id")).toMatch(UUID_V4);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(r.store.calls).toEqual([method]);
    });

    it("hands the store the validated business date or the lower-case Slot reference, and nothing for the sales guide", async () => {
      const r = publicReadRig();
      await r.get(path);
      expect(r.store.karaokeDates).toEqual(
        key === "karaokeBuckets" || key === "karaokeSlots" ? [KARAOKE_DATE] : [],
      );
      expect(r.store.karaokeRefs).toEqual(
        key === "karaokeSlotDetail" ? [KARAOKE_SLOT_REFS[0]] : [],
      );
    });

    it("POST, PUT, PATCH and DELETE are 405 METHOD_NOT_ALLOWED with Allow: GET, HEAD and never reach the store", async () => {
      for (const verb of ["POST", "PUT", "PATCH", "DELETE"]) {
        const r = publicReadRig();
        const res = await r.send(path, {
          method: verb,
          headers: { Origin: WEB, "Content-Type": "application/json" },
          ...(verb === "DELETE" ? {} : { body: "{}" }),
        });
        expect(res.status, verb).toBe(405);
        expect(res.headers.get("Allow"), verb).toBe("GET, HEAD");
        expect((await errorOf(res)).code, verb).toBe("METHOD_NOT_ALLOWED");
        expect(r.store.calls, verb).toEqual([]);
      }
    });

    it.each([
      "?limit=10",
      "?cursor=x",
      "?sort=usage_start",
      "?date=2030-06-15",
      "?hour=10",
      "?state=SOLD",
      "?x=1&x=2",
      "?=1",
    ])(
      "query %s is 400 VALIDATION_FAILED with details null and no store call (no cursor, no limit, no sort, no filter)",
      async (query) => {
        const r = publicReadRig();
        const res = await r.get(`${path}${query}`);
        expect(res.status).toBe(400);
        const error = await errorOf(res);
        expect(error.code).toBe("VALIDATION_FAILED");
        expect(error.details).toBeNull();
        expect(r.store.calls).toEqual([]);
      },
    );

    it("without the publicContent dependency the route fails closed: 503 TEMPORARY_UNAVAILABLE", async () => {
      const r = publicReadRig({ omitPublicContent: true });
      const res = await r.get(path);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    });

    it("FP.DB.INSIDE_STATEMENT is 503 DATABASE_TEMPORARY_FAILURE (retryable) with no-store, never an empty list, available_count 0 or a 404 (KRK-AVL-005)", async () => {
      const r = publicReadRig();
      r.store.inject("FP.DB.INSIDE_STATEMENT");
      const res = await r.get(path);
      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const text = await res.text();
      const body = JSON.parse(text) as { error: { code: string; retryable: boolean } };
      expect(body.error.code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(body.error.retryable).toBe(true);
      expect(text).not.toContain("items");
      expect(text).not.toContain("available_count");
    });

    it("two or more Events (PUBLIC.MULTIPLE_EVENTS) are 500 INTERNAL_ERROR and no row is returned (API-PUB-READ-002)", async () => {
      const r = publicReadRig();
      r.store.inject("PUBLIC.MULTIPLE_EVENTS");
      const res = await r.get(path);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text).error.code).toBe("INTERNAL_ERROR");
      expect(text).not.toContain("Synthetic");
    });

    it("two or more Karaoke Sales Configurations (PUBLIC.MULTIPLE_CONFIGURATIONS) are 500 INTERNAL_ERROR for all four Operations and no row is returned (API-PUB-KRK-001)", async () => {
      const r = publicReadRig();
      r.store.inject("PUBLIC.MULTIPLE_CONFIGURATIONS");
      const res = await r.get(path);
      expect(res.status).toBe(500);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const text = await res.text();
      expect(JSON.parse(text).error.code).toBe("INTERNAL_ERROR");
      expect(text).not.toContain("Synthetic");
    });

    it("an unclassified store failure (PUBLIC.STORE_THROWS) is 500 INTERNAL_ERROR without the failure text", async () => {
      const r = publicReadRig();
      r.store.inject("PUBLIC.STORE_THROWS");
      const res = await r.get(path);
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain("synthetic public store failure");
    });

    it("never verifies a token or reads a Principal, with or without Authorization and Cookie", async () => {
      for (const authorization of [`Bearer ${GOOD}`, `Bearer ${BAD}`, ""]) {
        const r = publicReadRig();
        const res = await r.get(path, {
          Authorization: authorization,
          Cookie: "session=synthetic",
        });
        expect(res.status, authorization).toBe(200);
        expect(r.verifications(), authorization).toBe(0);
        expect(r.principalReads(), authorization).toBe(0);
      }
    });

    it("is rate limited as public_read: one Stage 1 evaluation with the per-IP burst / sustained and the public_read global rule", async () => {
      const r = publicReadRig();
      expect((await r.get(path)).status).toBe(200);
      expect(r.trs.store.calls).toHaveLength(1);
      const [call] = r.trs.store.calls;
      expect(call?.mode).toBe("admit");
      expect(
        call?.rules
          .map((rule) => [rule.limit, rule.windowMs])
          .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
      ).toEqual([
        [20, 10_000],
        [120, 60_000],
        [10_000, 60_000],
      ]);
    });

    it("the 21st request from one IP within 10 s is 429 RATE_LIMIT_EXCEEDED with an integer Retry-After and the store was called 20 times (SEC-ABU-017)", async () => {
      const r = publicReadRig();
      for (let i = 0; i < 20; i += 1) expect((await r.get(path)).status, `#${i + 1}`).toBe(200);
      const refused = await r.get(path);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
      expect((await errorOf(refused)).code).toBe("RATE_LIMIT_EXCEEDED");
      expect(r.store.count(method)).toBe(20);
    });

    it("a rate limit store failure is 503 TEMPORARY_UNAVAILABLE and the public store is not called (SEC-ABU-019)", async () => {
      const r = publicReadRig();
      r.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
      const res = await r.get(path);
      expect(res.status).toBe(503);
      expect(r.store.calls).toEqual([]);
      expect(completion(r.records)[0]).toMatchObject({
        operation_id: operationId,
        http_status: 503,
      });
    });

    it("the completion log carries the Operation ID and the route template, and not the raw date or reference", async () => {
      const r = publicReadRig();
      expect((await r.get(path)).status).toBe(200);
      expect(completion(r.records)).toHaveLength(1);
      expect(completion(r.records)[0]).toMatchObject({
        operation_id: operationId,
        http_route: ROUTE_OF[key],
        http_method: "GET",
        http_status: 200,
      });
      const lines = r.lines.join("\n");
      expect(lines).not.toContain(KARAOKE_SLOT_REFS[0]);
      expect(lines).not.toContain(KARAOKE_DATE);
    });

    it("a configuration value the response cannot carry or the contract does not list is 503 TEMPORARY_UNAVAILABLE for a Slot-less answer too, never a 404 or an empty list (API-PUB-KRK-006, A-1)", async () => {
      for (const bad of [
        config({ salesStartsAt: "infinity" }),
        config({ salesStartsAt: "-infinity" }),
        config({ salesEndsAt: "infinity" }),
        config({ saleControlState: "PAUSED" as unknown as "ENABLED" }),
      ]) {
        const r = publicReadRig();
        withConfiguration(r, bad);
        const res = await r.get(path);
        expect(res.status, JSON.stringify(bad)).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const text = await res.text();
        expect(JSON.parse(text).error.code, JSON.stringify(bad)).toBe("TEMPORARY_UNAVAILABLE");
        expect(text).not.toContain("items");
      }
    });

    it("a Slot-less answer with a valid configuration is the Operation's own empty / 404 answer (A-1: validation comes before it, not instead of it)", async () => {
      const r = publicReadRig();
      withConfiguration(r, config());
      const res = await r.get(path);
      if (key === "karaokeSales") {
        expect(res.status).toBe(200);
        expect(((await res.json()) as { data: unknown }).data).toEqual(
          karaokeSalesDto("SALES_STOPPED", []),
        );
      } else if (key === "karaokeSlotDetail") {
        expect(res.status).toBe(404);
        expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
      } else {
        expect(res.status).toBe(200);
        expect(((await res.json()) as { data: unknown }).data).toEqual({ items: [] });
      }
    });

    it("a row the response schema refuses is 503 TEMPORARY_UNAVAILABLE for the whole Operation, never skipped, guessed or sent (the sales guide has no Slot row)", async () => {
      if (key === "karaokeSales") return;
      // A bucket carries no reference, so a malformed reference is only a failure for the Slot reads.
      const badRefs = [
        row(1, { publicRef: "00000000-0000-0000-0000-000000000000" }),
        // A reference with hex letters, so that upper-casing changes it.
        row(1, { publicRef: "00000000-0000-4000-8000-00000000abcd".toUpperCase() }),
      ];
      for (const bad of [
        row(1, { state: "PAUSED" as unknown as "AVAILABLE" }),
        row(1, { usageEnd: "infinity" }),
        row(1, { usageStart: "-infinity" }),
        ...(key === "karaokeBuckets" ? [] : badRefs),
      ]) {
        const r = publicReadRig();
        r.store.set({
          karaokeDaySlots: {
            status: "ok",
            configuration: config(),
            hasUndatableSlot: false,
            items: [row(0), bad, row(2)],
          },
          karaokeSlot: { status: "found", configuration: config(), slot: bad },
        });
        const res = await r.get(path);
        expect(res.status, JSON.stringify(bad)).toBe(503);
        const text = await res.text();
        expect(JSON.parse(text).error.code, JSON.stringify(bad)).toBe("TEMPORARY_UNAVAILABLE");
        expect(text).not.toContain("slot_ref");
        expect(text).not.toContain("available_count");
      }
    });

    it("a Slot without a business date (a non-finite or out-of-range usage_start) is 503 TEMPORARY_UNAVAILABLE and is not dropped from the answer (API-PUB-KRK-002 / 006, A-2)", async () => {
      const r = publicReadRig();
      r.store.set({
        karaokeSales: {
          status: "ok",
          configuration: config(),
          saleDates: [...KARAOKE_SALE_DATES],
          hasInvalidSlot: true,
        },
        karaokeDaySlots: {
          status: "ok",
          configuration: config(),
          hasUndatableSlot: true,
          items: key === "karaokeSlots" ? karaokeSlotRows() : [],
        },
        karaokeSlot: {
          status: "found",
          configuration: config(),
          slot: row(0, { businessDate: null, hour: null }),
        },
      });
      const res = await r.get(path);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    });

    it("a store row that carries Internal IDs, the cycle end, Scope, Hold or Order information, counters or the control state never reaches the response (the DTO is built field by field)", async () => {
      const r = publicReadRig();
      const extraConfig = {
        ...config(),
        id: `${NONPUBLIC_MARKER}-config-id`,
        publicRef: `${NONPUBLIC_MARKER}-config-ref`,
        eventId: `${NONPUBLIC_MARKER}-event`,
        createdAt: `${NONPUBLIC_MARKER}-created`,
      } as KaraokeConfigurationRowFixture;
      const extraRow = {
        ...row(0),
        id: `${NONPUBLIC_MARKER}-id`,
        cycleEnd: `${NONPUBLIC_MARKER}-cycle`,
        exclusiveScopeId: `${NONPUBLIC_MARKER}-scope`,
        scopeRef: `${NONPUBLIC_MARKER}-scope-ref`,
        generationCauseKey: `${NONPUBLIC_MARKER}-cause`,
        holdOwner: `${NONPUBLIC_MARKER}-owner`,
        orderRef: `${NONPUBLIC_MARKER}-order`,
        reservationRef: `${NONPUBLIC_MARKER}-reservation`,
        heldCount: 424242,
      } as KaraokeSlotRowFixture;
      r.store.set({
        karaokeSales: {
          status: "ok",
          configuration: extraConfig,
          saleDates: [...KARAOKE_SALE_DATES],
          hasInvalidSlot: false,
        },
        karaokeDaySlots: {
          status: "ok",
          configuration: extraConfig,
          hasUndatableSlot: false,
          items: [extraRow],
        },
        karaokeSlot: { status: "found", configuration: extraConfig, slot: extraRow },
      });
      const res = await r.get(path);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(NONPUBLIC_MARKER);
      for (const value of [
        "424242",
        "saleControlState",
        "sale_control_state",
        "cycle_end",
        "cycleEnd",
        "scope",
        "generation",
        "hold",
        "order_ref",
        "reservation",
        "paymentWindowTooShort",
        "salesNotStarted",
        '"state"',
      ])
        expect(text, value).not.toContain(value);
    });
  },
);

describe("TC-API-011-001 API-PUB-006 Karaoke sales guide (API-PUB-KRK-001 / 003 / 005)", () => {
  it("returns the guide of this release: SALES_STOPPED while no purchase route is registered, with price, period, limit, the 15 + 5 minute unit and the sale dates, and exactly the API-PUB-KRK-005 keys", async () => {
    const r = publicReadRig();
    const res = await r.get(SALES);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).toEqual(karaokeSalesDto("SALES_STOPPED"));
    expect(Object.keys(data).sort()).toEqual(
      [
        "availability",
        "name",
        "purchase_limit",
        "sale_dates",
        "sales_ends_at",
        "sales_starts_at",
        "standard_maintenance_minutes",
        "standard_usage_minutes",
        "unavailable_reason",
        "unit_price",
      ].sort(),
    );
  });

  it("keeps the period reasons ahead of the missing purchase route (API-PUB-KRK-003, the same order as API-PUB-005): SALES_NOT_STARTED, SALES_CLOSED, then SALES_STOPPED for SUSPENDED and for an ENABLED one in period", async () => {
    const reasonOf = async (overrides: Partial<KaraokeConfigurationRowFixture>) => {
      const r = publicReadRig();
      r.store.set({
        karaokeSales: {
          status: "ok",
          configuration: config(overrides),
          saleDates: [...KARAOKE_SALE_DATES],
          hasInvalidSlot: false,
        },
      });
      const body = (await (await r.get(SALES)).json()) as {
        data: { availability: string; unavailable_reason: string | null };
      };
      return [body.data.availability, body.data.unavailable_reason];
    };
    expect(await reasonOf({ salesNotStarted: true })).toEqual(["UNAVAILABLE", "SALES_NOT_STARTED"]);
    expect(await reasonOf({ salesClosed: true })).toEqual(["UNAVAILABLE", "SALES_CLOSED"]);
    expect(await reasonOf({ saleControlState: "SUSPENDED" })).toEqual([
      "UNAVAILABLE",
      "SALES_STOPPED",
    ]);
    expect(await reasonOf({})).toEqual(["UNAVAILABLE", "SALES_STOPPED"]);
  });

  it("never answers SOLD_OUT or a Slot reason, and carries lossless money and the limit as given", async () => {
    const r = publicReadRig();
    r.store.set({
      karaokeSales: {
        status: "ok",
        configuration: config({ unitAmount: "9007199254740993", purchaseLimit: 2147483647 }),
        saleDates: [],
        hasInvalidSlot: false,
      },
    });
    const data = ((await (await r.get(SALES)).json()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      unit_price: { amount: "9007199254740993", currency: "JPY" },
      purchase_limit: 2147483647,
      sale_dates: [],
    });
    expect(JSON.stringify(data)).not.toMatch(/SOLD_OUT|"HELD"|"SOLD"|PAYMENT_WINDOW/);
  });

  it("no Event and no Karaoke Sales Configuration are 404 RESOURCE_NOT_FOUND (details null) with no-store, not an empty guide (SPEC-180 INF-SEED-006: Karaoke may be deferred)", async () => {
    const r = publicReadRig();
    r.store.set({ karaokeSales: { status: "no_configuration" } });
    const res = await r.get(SALES);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const error = await errorOf(res);
    expect(error.code).toBe("RESOURCE_NOT_FOUND");
    expect(error.details).toBeNull();
  });

  it("a response whose sale_dates are not ascending and distinct, or that carries an impossible date, is 503 TEMPORARY_UNAVAILABLE", async () => {
    for (const saleDates of [
      ["2030-06-16", "2030-06-15"],
      ["2030-06-15", "2030-06-15"],
      ["2030-02-30"],
    ]) {
      const r = publicReadRig();
      r.store.set({
        karaokeSales: {
          status: "ok",
          configuration: config(),
          saleDates,
          hasInvalidSlot: false,
        },
      });
      const res = await r.get(SALES);
      expect(res.status, JSON.stringify(saleDates)).toBe(503);
      expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    }
  });
});

describe("TC-API-011-001 API-PUB-007 Karaoke 1-hour buckets (API-PUB-KRK-002 / 005, KRK-AVL-004 / 005)", () => {
  it("returns one bucket per hour that has a Slot, in hour order, total_count over every state and available_count 0 in this release (the AVAILABLE and SALES_STOPPED Slots are SALES_STOPPED)", async () => {
    const r = publicReadRig();
    const res = await r.get(buckets(KARAOKE_DATE));
    expect(((await res.json()) as { data: unknown }).data).toEqual({
      items: [
        { hour: 10, total_count: 3, available_count: 0 },
        { hour: 11, total_count: 2, available_count: 0 },
        { hour: 23, total_count: 1, available_count: 0 },
      ],
    });
  });

  it("a day without a Slot, and no Event or no configuration, are 200 with items: [] (not a 404, not a 24-hour list of zero counts)", async () => {
    const r = publicReadRig();
    r.store.set({
      karaokeDaySlots: {
        status: "ok",
        configuration: config(),
        hasUndatableSlot: false,
        items: [],
      },
    });
    const empty = await r.get(buckets(KARAOKE_EMPTY_DATE));
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { data: unknown }).data).toEqual({ items: [] });
    expect(r.store.karaokeDates).toEqual([KARAOKE_EMPTY_DATE]);
    r.store.set({ karaokeDaySlots: { status: "no_configuration" } });
    const none = await r.get(buckets(KARAOKE_DATE));
    expect(none.status).toBe(200);
    expect(((await none.json()) as { data: unknown }).data).toEqual({ items: [] });
  });

  it("each bucket has exactly hour, total_count and available_count", async () => {
    const r = publicReadRig();
    const body = (await (await r.get(buckets(KARAOKE_DATE))).json()) as {
      data: { items: Record<string, unknown>[] };
    };
    for (const item of body.data.items)
      expect(Object.keys(item).sort()).toEqual(["available_count", "hour", "total_count"]);
  });

  it("a Slot that starts at 23:40 JST and whose cycle ends the next JST day is counted once, in hour 23 of its own business date", async () => {
    const r = publicReadRig();
    r.store.set({
      karaokeDaySlots: {
        status: "ok",
        configuration: config(),
        hasUndatableSlot: false,
        items: [row(5)],
      },
    });
    const data = ((await (await r.get(buckets(KARAOKE_DATE))).json()) as { data: unknown }).data;
    expect(data).toEqual({ items: [{ hour: 23, total_count: 1, available_count: 0 }] });
  });

  it("a Slot whose hour the store reports outside 0..23 is 503 TEMPORARY_UNAVAILABLE, not a bucket", async () => {
    const r = publicReadRig();
    r.store.set({
      karaokeDaySlots: {
        status: "ok",
        configuration: config(),
        hasUndatableSlot: false,
        items: [row(0, { hour: 24 })],
      },
    });
    const res = await r.get(buckets(KARAOKE_DATE));
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
  });
});

describe("TC-API-011-001 API-PUB-008 Karaoke slots of a business date (API-PUB-KRK-002 / 004 / 005, SPEC-110 §27)", () => {
  it("returns every Slot of the day (AVAILABLE, HELD, SOLD and SALES_STOPPED rows) in the store's order with the reasons of this release, and exactly the §27 keys", async () => {
    const r = publicReadRig();
    const body = (await (await r.get(slots(KARAOKE_DATE))).json()) as {
      data: { items: Record<string, unknown>[] };
    };
    expect(body.data.items).toEqual(karaokeSlotDtos());
    expect(body.data.items.map((item) => item.unavailable_reason)).toEqual([
      "SALES_STOPPED",
      "SALES_STOPPED",
      "HELD",
      "SOLD",
      "SALES_STOPPED",
      "SALES_STOPPED",
    ]);
    for (const item of body.data.items)
      expect(Object.keys(item).sort()).toEqual(
        ["availability", "slot_ref", "unavailable_reason", "usage_end", "usage_start"].sort(),
      );
  });

  it("two Slots that start at the same time (different Scopes) are both returned and Scope is not shown", async () => {
    const r = publicReadRig();
    const twin = row(1, { usageStart: row(0).usageStart, usageEnd: row(0).usageEnd });
    r.store.set({
      karaokeDaySlots: {
        status: "ok",
        configuration: config(),
        hasUndatableSlot: false,
        items: [row(0), twin],
      },
    });
    const items = (
      (await (await r.get(slots(KARAOKE_DATE))).json()) as {
        data: { items: { slot_ref: string }[] };
      }
    ).data.items;
    expect(items.map((item) => item.slot_ref)).toEqual([
      KARAOKE_SLOT_REFS[0],
      KARAOKE_SLOT_REFS[1],
    ]);
  });

  it("a day without a Slot is 200 with items: []; no Event or no configuration is 200 with items: []", async () => {
    const r = publicReadRig();
    r.store.set({ karaokeDaySlots: { status: "no_configuration" } });
    expect(
      ((await (await r.get(slots(KARAOKE_EMPTY_DATE))).json()) as { data: unknown }).data,
    ).toEqual({ items: [] });
    r.store.set({
      karaokeDaySlots: {
        status: "ok",
        configuration: config(),
        hasUndatableSlot: false,
        items: [],
      },
    });
    expect(
      ((await (await r.get(slots(KARAOKE_EMPTY_DATE))).json()) as { data: unknown }).data,
    ).toEqual({ items: [] });
  });

  it("an unknown Slot State, a non-finite instant or a non-canonical reference in the list fails the whole list with 503, not a shorter list", async () => {
    const r = publicReadRig();
    r.store.set({
      karaokeDaySlots: {
        status: "ok",
        configuration: config(),
        hasUndatableSlot: false,
        items: [row(0), row(1, { state: "PAUSED" as unknown as "AVAILABLE" })],
      },
    });
    const res = await r.get(slots(KARAOKE_DATE));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(KARAOKE_SLOT_REFS[0]);
  });
});

describe("TC-API-011-001 Path {date} of API-PUB-007 / 008 (API-PUB-KRK-002, SPEC-110 §10)", () => {
  const INVALID_DATES = [
    ["a date that does not exist", "2027-02-29"],
    ["month 13", "2026-13-01"],
    ["day 31 of April", "2026-04-31"],
    ["day 00", "2026-06-00"],
    ["year 0000", "0000-01-01"],
    ["year 10000", "10000-01-01"],
    ["a one-digit month", "2026-1-01"],
    ["no hyphens", "20260115"],
    ["a time part", "2026-06-15T00:00:00Z"],
    ["a leading space", "%202026-06-15"],
    ["a trailing space", "2026-06-15%20"],
    ["an encoded slash", "2026%2F06%2F15"],
    ["text", "today"],
  ] as const;

  it.each(
    INVALID_DATES.flatMap(([label, date]) => [
      [label, date, "buckets"] as const,
      [label, date, "slots"] as const,
    ]),
  )(
    "%s (%s) on %s is 400 VALIDATION_FAILED (details null) with no-store before any read",
    async (_label, date, which) => {
      const r = publicReadRig();
      const res = await r.get(which === "buckets" ? buckets(date) : slots(date));
      expect(res.status).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const error = await errorOf(res);
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(error.details).toBeNull();
      expect(r.store.calls).toEqual([]);
    },
  );

  it("a valid date outside the Event, a leap day and the first and last supported dates are read as they are", async () => {
    for (const date of ["2028-02-29", "0001-01-01", "9999-12-31", KARAOKE_EMPTY_DATE]) {
      for (const which of [buckets, slots]) {
        const r = publicReadRig();
        const res = await r.get(which(date));
        expect(res.status, date).toBe(200);
        expect(r.store.karaokeDates, date).toEqual([date]);
      }
    }
  });

  it("the Path is validated before the store is asked about counts: an invalid date is 400 even when the store would answer 500", async () => {
    const r = publicReadRig();
    r.store.inject("PUBLIC.MULTIPLE_EVENTS");
    expect((await r.get(buckets("2027-02-29"))).status).toBe(400);
    expect((await r.get(slots("2027-02-29"))).status).toBe(400);
    expect(r.store.calls).toEqual([]);
  });

  it("the counts come before the Slot lookup: with two configurations an empty day and a missing Slot are 500, not an empty list or a 404", async () => {
    const r = publicReadRig();
    r.store.inject("PUBLIC.MULTIPLE_CONFIGURATIONS");
    for (const path of [
      buckets(KARAOKE_EMPTY_DATE),
      slots(KARAOKE_EMPTY_DATE),
      detail(UNKNOWN_KARAOKE_SLOT_REF),
    ])
      expect((await r.get(path)).status, path).toBe(500);
  });
});

describe("TC-API-011-001 API-PUB-009 Karaoke Slot detail (API-PUB-KRK-001 / 004 / 005, SPEC-110 §9 publicRefInput)", () => {
  it("returns the §27 Slot plus unit_price and purchase_limit; an AVAILABLE row is SALES_STOPPED in this release, a HELD or SOLD one keeps its reason", async () => {
    for (const [index, reason] of [
      [0, "SALES_STOPPED"],
      [2, "HELD"],
      [3, "SOLD"],
      [4, "SALES_STOPPED"],
    ] as const) {
      const r = publicReadRig();
      r.store.set({
        karaokeSlot: { status: "found", configuration: config(), slot: row(index) },
      });
      const res = await r.get(detail(KARAOKE_SLOT_REFS[index]));
      expect(res.status, String(index)).toBe(200);
      const data = ((await res.json()) as { data: Record<string, unknown> }).data;
      expect(data).toEqual(karaokeSlotDetailDtoOf(row(index), reason));
      expect(Object.keys(data).sort()).toEqual(
        [
          "availability",
          "purchase_limit",
          "slot_ref",
          "unavailable_reason",
          "unit_price",
          "usage_end",
          "usage_start",
        ].sort(),
      );
    }
  });

  it("an unknown slot_ref is 404 RESOURCE_NOT_FOUND (details null) with no-store and no Slot data", async () => {
    const r = publicReadRig();
    r.store.set({ karaokeSlot: { status: "not_found", configuration: config() } });
    const res = await r.get(detail(UNKNOWN_KARAOKE_SLOT_REF));
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const error = await errorOf(res);
    expect(error.code).toBe("RESOURCE_NOT_FOUND");
    expect(error.details).toBeNull();
    expect(r.store.karaokeRefs).toEqual([UNKNOWN_KARAOKE_SLOT_REF]);
  });

  it("no Event and no Karaoke Sales Configuration are 404 too, and two Events or two configurations are 500", async () => {
    const r = publicReadRig();
    r.store.set({ karaokeSlot: { status: "no_configuration" } });
    expect((await r.get(detail(KARAOKE_SLOT_REFS[0]))).status).toBe(404);
    r.store.set({ karaokeSlot: { status: "multiple_events" } });
    expect((await r.get(detail(KARAOKE_SLOT_REFS[0]))).status).toBe(500);
    r.store.set({ karaokeSlot: { status: "multiple_configurations" } });
    expect((await r.get(detail(KARAOKE_SLOT_REFS[0]))).status).toBe(500);
  });

  it("an upper- or mixed-case slot_ref is read as its lower-case canonical form", async () => {
    for (const value of [
      KARAOKE_SLOT_REFS[0].toUpperCase(),
      "00000000-0000-4000-8000-00000000005A",
    ]) {
      const r = publicReadRig();
      const res = await r.get(detail(value));
      expect(res.status, value).toBe(200);
      expect(r.store.karaokeRefs, value).toEqual([value.toLowerCase()]);
    }
  });

  it.each([
    ["not a UUID", "slot-1"],
    ["the nil UUID", "00000000-0000-0000-0000-000000000000"],
    ["the max UUID", "ffffffff-ffff-ffff-ffff-ffffffffffff"],
    ["the max UUID in upper case", "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"],
    ["version digit 0", "00000000-0000-0000-8000-000000000051"],
    ["variant digit c", "00000000-0000-4000-c000-000000000051"],
    ["no hyphens", "00000000000040008000000000000051"],
    ["a URN prefix", "urn:uuid:00000000-0000-4000-8000-000000000051"],
    ["surrounding spaces", "%2000000000-0000-4000-8000-000000000051%20"],
  ])(
    "slot_ref %s is 400 VALIDATION_FAILED (details null) before any read",
    async (_label, value) => {
      const r = publicReadRig();
      const res = await r.get(detail(value));
      expect(res.status).toBe(400);
      const error = await errorOf(res);
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(error.details).toBeNull();
      expect(r.store.calls).toEqual([]);
    },
  );

  it("the price and limit of the response come from the configuration of the row's answer, with lossless money", async () => {
    const r = publicReadRig();
    r.store.set({
      karaokeSlot: {
        status: "found",
        configuration: config({ unitAmount: "9007199254740993", purchaseLimit: 2147483647 }),
        slot: row(0),
      },
    });
    const data = (
      (await (await r.get(detail(KARAOKE_SLOT_REFS[0]))).json()) as {
        data: unknown;
      }
    ).data;
    expect(data).toMatchObject({
      unit_price: { amount: "9007199254740993", currency: "JPY" },
      purchase_limit: 2147483647,
    });
  });
});

describe("TC-API-011-001 with the Karaoke purchase Operation registered (API-PUB-KRK-003 / 004, UCR-110-004: the sale state follows the route registry)", () => {
  const mounted = (store: ReturnType<typeof createRecordingPublicContentStore>) =>
    publicRoutesApp({ registry: registryWithKaraokePurchase(), store });
  const jsonOf = async (res: Response) =>
    ((await res.json()) as { data: unknown; meta: unknown }).data;
  const MOUNTED_REASONS: (KaraokeSlotReason | null)[] = [
    null,
    null,
    "HELD",
    "SOLD",
    "SALES_STOPPED",
    null,
  ];

  it("the sales guide is AVAILABLE in its period, the Slots follow the state and the period, and the buckets count the AVAILABLE ones", async () => {
    const store = createRecordingPublicContentStore();
    const app = mounted(store);
    const guide = await app.request(SALES);
    expect(guide.status).toBe(200);
    expect(await guide.json()).toEqual({
      data: karaokeSalesDto(null),
      meta: { request_id: KARAOKE_MOUNTED_REQUEST_ID },
    });
    const list = await app.request(slots(KARAOKE_DATE));
    expect(await jsonOf(list)).toEqual({
      items: karaokeSlotRows().map((slot, index) =>
        karaokeSlotDtoOf(slot, MOUNTED_REASONS[index] ?? null),
      ),
    });
    const bucketList = await app.request(buckets(KARAOKE_DATE));
    expect(await jsonOf(bucketList)).toEqual({ items: karaokeBucketDtos(MOUNTED_REASONS) });
    expect(karaokeBucketDtos(MOUNTED_REASONS)).toEqual([
      { hour: 10, total_count: 3, available_count: 2 },
      { hour: 11, total_count: 2, available_count: 0 },
      { hour: 23, total_count: 1, available_count: 1 },
    ]);
    const one = await app.request(detail(KARAOKE_SLOT_REFS[0]));
    expect(await jsonOf(one)).toEqual(karaokeSlotDetailDtoOf(row(0), null));
  });

  it("not started, closed, SUSPENDED and a short payment window give their reasons to the AVAILABLE Slots only, in that order; HELD and SOLD keep theirs", async () => {
    const reasons = async (
      configuration: KaraokeConfigurationRowFixture,
      rows: KaraokeSlotRowFixture[],
    ) => {
      const store = createRecordingPublicContentStore();
      store.set({
        karaokeDaySlots: { status: "ok", configuration, hasUndatableSlot: false, items: rows },
      });
      const res = await mounted(store).request(slots(KARAOKE_DATE));
      return ((await jsonOf(res)) as { items: { unavailable_reason: string | null }[] }).items.map(
        (item) => item.unavailable_reason,
      );
    };
    const rows = [row(0), row(1, { paymentWindowTooShort: true }), row(2), row(3)];
    expect(await reasons(config({ salesNotStarted: true }), rows)).toEqual([
      "SALES_NOT_STARTED",
      "SALES_NOT_STARTED",
      "HELD",
      "SOLD",
    ]);
    expect(await reasons(config({ salesClosed: true }), rows)).toEqual([
      "SALES_CLOSED",
      "SALES_CLOSED",
      "HELD",
      "SOLD",
    ]);
    expect(await reasons(config({ saleControlState: "SUSPENDED" }), rows)).toEqual([
      "SALES_STOPPED",
      "SALES_STOPPED",
      "HELD",
      "SOLD",
    ]);
    expect(await reasons(config(), rows)).toEqual([
      null,
      "PAYMENT_WINDOW_TOO_SHORT",
      "HELD",
      "SOLD",
    ]);
  });
});

describe("TC-API-011-001 independence of the public Operations (API-PUB-READ-006)", () => {
  it("a failure of one Karaoke read does not fail the other public reads (Goods, Entry), nor the other Karaoke reads, and theirs do not fail the Karaoke reads", async () => {
    const r = publicReadRig({ store: createRecordingPublicContentStore() });
    r.store.inject("FP.DB.INSIDE_STATEMENT", "listKaraokeDaySlots");
    expect((await r.get(buckets(KARAOKE_DATE))).status).toBe(503);
    expect((await r.get(slots(KARAOKE_DATE))).status).toBe(503);
    expect((await r.get(SALES)).status).toBe(200);
    expect((await r.get(detail(KARAOKE_SLOT_REFS[0]))).status).toBe(200);
    expect((await r.get(`${BASE}/goods`)).status).toBe(200);
    expect((await r.get(`${BASE}/entry-offerings`)).status).toBe(200);
    r.store.inject("FP.DB.INSIDE_STATEMENT", "listGoods");
    expect((await r.get(`${BASE}/goods`)).status).toBe(503);
    expect((await r.get(buckets(KARAOKE_DATE))).status).toBe(200);
    r.store.inject("FP.DB.INSIDE_STATEMENT", "listEntryOfferings");
    expect((await r.get(slots(KARAOKE_DATE))).status).toBe(200);
  });

  it("two Karaoke Sales Configurations fail only the Karaoke reads", async () => {
    const r = publicReadRig({ store: createRecordingPublicContentStore() });
    r.store.inject("PUBLIC.MULTIPLE_CONFIGURATIONS");
    expect((await r.get(SALES)).status).toBe(500);
    expect((await r.get(`${BASE}/goods`)).status).toBe(200);
    expect((await r.get(`${BASE}/entry-offerings`)).status).toBe(200);
    expect((await r.get(`${BASE}/event`)).status).toBe(200);
  });
});
