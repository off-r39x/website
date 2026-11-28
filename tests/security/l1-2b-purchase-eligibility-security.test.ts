// PR-L1-2b C1 (TC-API-005-209, G5): security properties of API-PUR-ELG-001 (SPEC-110 §28, §53-§55,
// SEC-API-029, DEV-API-004 / 005, DEV-RLM-007) on createApp with a recording stub store. Written before the
// route exists, so each case fails until PR-L1-2b C4. Synthetic values only; the markers below must never
// reach a response or a log line.
import { describe, expect, it } from "vitest";
import {
  bearer,
  createRecordingPurchaseEligibilityStore,
  ENTRY_REF,
  eligibilityRig,
  entryRow,
  errorOf,
  GOOD,
  GOODS_REF,
  goodsRow,
  KARAOKE_REF,
  MISSING_REF,
  mixedBody,
  OTHER_PROFILE_MARKER,
  principalRow,
  requestItem,
  SUBJECT,
  WEB,
} from "../harness/api/purchase-eligibility.ts";

/** A quantity no log or response field would carry by chance. */
const QUANTITY_MARKER = 1234567;
const ALLOWED_KEYS = [
  "kind",
  "max_purchasable_quantity",
  "purchasable",
  "reasons",
  "target_ref",
].sort();

describe("TC-API-005-209 client authority is refused and the subject is the verified one (SPEC-110 §53 / §54, DEV-API-005)", () => {
  it("TC-API-005-209 profile_ref, customer_profile_id, auth_subject, unit_price and owner in the body are 400 VALIDATION_FAILED and the store is not read", async () => {
    for (const field of [
      "profile_ref",
      "customer_profile_id",
      "auth_subject",
      "unit_price",
      "owner",
    ]) {
      for (const where of ["top", "item"] as const) {
        const r = eligibilityRig();
        const body =
          where === "top"
            ? { ...mixedBody(), [field]: SUBJECT }
            : { items: [{ ...requestItem("ENTRY", ENTRY_REF), [field]: SUBJECT }] };
        const res = await r.post(body);
        expect(res.status, `${where} ${field}`).toBe(400);
        const error = await errorOf(res);
        expect(error.code, `${where} ${field}`).toBe("VALIDATION_FAILED");
        expect(error.details, `${where} ${field}`).toBeNull();
        expect(r.store.calls, `${where} ${field}`).toEqual([]);
      }
    }
  });

  it("TC-API-005-209 the store is only ever called with the verified subject, whatever the headers and query say", async () => {
    const r = eligibilityRig();
    const other = "00000000-0000-4000-8000-0000000000a2";
    const res = await r.send(
      `/api/v1/self/purchases/eligibility?auth_subject=${other}&profile_ref=${other}`,
      {
        method: "POST",
        headers: {
          ...bearer,
          Origin: WEB,
          "Content-Type": "application/json",
          "X-Auth-Subject": other,
          "X-Profile-Ref": other,
        },
        body: JSON.stringify(mixedBody()),
      },
    );
    expect(res.status).toBe(200);
    expect(r.store.calls).toHaveLength(1);
    expect(r.store.calls.map((call) => call.authSubject)).toEqual([SUBJECT]);
  });

  it("TC-API-005-209 a Staff or Administrator Principal is also asked as itself, never as another Profile (AR-ROLE-011)", async () => {
    const r = eligibilityRig({ principal: () => principalRow("admin") });
    expect((await r.post(mixedBody())).status).toBe(200);
    expect(r.store.calls.map((call) => call.authSubject)).toEqual([SUBJECT]);
  });
});

describe("TC-API-005-209 the response is an allowlist (SPEC-110 §55, DEV-API-004, INV-010-08)", () => {
  it("TC-API-005-209 an item has the five keys only, with no counter, limit, own consumption, internal ID or other Profile's reference", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [
        entryRow({
          salesCapacity: 77,
          heldQuantity: 13,
          committedQuantity: 21,
          purchaseLimit: 5,
          ownHeldQuantity: 1,
          ownCommittedQuantity: 1,
        }),
      ],
      goods: [goodsRow()],
    });
    const r = eligibilityRig({ store });
    const res = await r.post(mixedBody());
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { data: { items: Record<string, unknown>[] }; meta: unknown };
    expect(Object.keys(body.data)).toEqual(["items"]);
    for (const entry of body.data.items) expect(Object.keys(entry).sort()).toEqual(ALLOWED_KEYS);
    for (const word of [
      "held_quantity",
      "committed_quantity",
      "capacity",
      "purchase_limit",
      "own_",
      "remaining",
      "profile_ref",
      "order",
      "hold",
      "reservation",
    ])
      expect(text, word).not.toContain(word);
    expect(text).not.toContain(OTHER_PROFILE_MARKER);
  });

  it("TC-API-005-209 a store row that carries extra fields (an Internal ID, another Profile's reference) never reaches the response: the DTO is built field by field", async () => {
    const polluted = {
      ...entryRow(),
      id: "9007199254740993",
      orderId: "42",
      otherProfileRef: OTHER_PROFILE_MARKER,
    };
    const store = createRecordingPurchaseEligibilityStore({ entries: [polluted] });
    const r = eligibilityRig({ store });
    const res = await r.post({ items: [requestItem("ENTRY", ENTRY_REF)] });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(OTHER_PROFILE_MARKER);
    expect(text).not.toContain("9007199254740993");
    expect(text).not.toContain("otherProfileRef");
    expect(
      Object.keys((JSON.parse(text) as { data: { items: object[] } }).data.items[0] ?? {}).sort(),
    ).toEqual(ALLOWED_KEYS);
  });

  it("TC-API-005-209 the answer for another Profile's consumption is the same shape: only the reasons of the counters differ, never an extra key", async () => {
    const quiet = eligibilityRig({
      store: createRecordingPurchaseEligibilityStore({ entries: [entryRow()] }),
    });
    const busy = eligibilityRig({
      store: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ heldQuantity: 10 })],
      }),
    });
    const a = (await (await quiet.post({ items: [requestItem("ENTRY", ENTRY_REF)] })).json()).data
      .items[0];
    const b = (await (await busy.post({ items: [requestItem("ENTRY", ENTRY_REF)] })).json()).data
      .items[0];
    expect(Object.keys(a).sort()).toEqual(ALLOWED_KEYS);
    expect(Object.keys(b).sort()).toEqual(ALLOWED_KEYS);
    expect(b.reasons).toContain("SOLD_OUT");
    expect(b.reasons).not.toContain("PURCHASE_LIMIT_EXCEEDED");
  });
});

describe("TC-API-005-209 logs and security events carry no target, quantity, reason, subject or token (DEV-RLM-007, OBS-SEC-007)", () => {
  const scenarios: [string, number, () => Promise<ReturnType<typeof eligibilityRig>>][] = [
    [
      "a 200",
      200,
      async () => {
        const r = eligibilityRig();
        await r.post({
          items: [
            requestItem("ENTRY", ENTRY_REF, QUANTITY_MARKER),
            requestItem("GOODS", GOODS_REF),
            requestItem("KARAOKE", KARAOKE_REF),
            requestItem("ENTRY", MISSING_REF),
          ],
        });
        return r;
      },
    ],
    [
      "a 400 validation failure",
      400,
      async () => {
        const r = eligibilityRig();
        await r.post({ items: [requestItem("ENTRY", ENTRY_REF, 0)], marker: QUANTITY_MARKER });
        return r;
      },
    ],
    [
      "a 409 unresolved Profile (a security event)",
      409,
      async () => {
        const r = eligibilityRig({ principal: () => principalRow("no_profile") });
        await r.post({ items: [requestItem("ENTRY", ENTRY_REF, QUANTITY_MARKER)] });
        return r;
      },
    ],
    [
      "a 503 database failure",
      503,
      async () => {
        const r = eligibilityRig();
        r.store.inject("FP.DB.INSIDE_STATEMENT");
        await r.post({ items: [requestItem("ENTRY", ENTRY_REF, QUANTITY_MARKER)] });
        return r;
      },
    ],
    [
      "a 500",
      500,
      async () => {
        const r = eligibilityRig();
        r.store.inject("PURCHASE.STORE_THROWS");
        await r.post({ items: [requestItem("ENTRY", ENTRY_REF, QUANTITY_MARKER)] });
        return r;
      },
    ],
  ];
  it.each(scenarios)("TC-API-005-209 %s", async (_label, status, run) => {
    const r = await run();
    // The scenario really happened (a request that is not routed would log nothing of interest).
    expect(r.records.find((x) => x.event_name === "http.request.completed")).toMatchObject({
      operation_id: "API-PUR-ELG-001",
      http_status: status,
    });
    expect(r.lines.length).toBeGreaterThan(0);
    const text = r.lines.join("\n");
    for (const secret of [
      ENTRY_REF,
      GOODS_REF,
      KARAOKE_REF,
      MISSING_REF,
      SUBJECT,
      GOOD,
      `Bearer`,
      "SALES_STOPPED",
      "NOT_PUBLIC_OR_NOT_FOUND",
      "SOLD_OUT",
      "PURCHASE_LIMIT_EXCEEDED",
      String(QUANTITY_MARKER),
      "synthetic purchase store failure",
    ])
      expect(text, secret).not.toContain(secret);
  });

  it("TC-API-005-209 the completion record has the Operation ID and no body-derived field", async () => {
    const r = eligibilityRig();
    await r.post(mixedBody());
    const record = r.records.find((x) => x.event_name === "http.request.completed");
    expect(record).toMatchObject({ operation_id: "API-PUR-ELG-001", http_status: 200 });
    for (const key of Object.keys(record ?? {}))
      expect(["target_ref", "items", "kind", "reasons", "requested_quantity"], key).not.toContain(
        key,
      );
  });
});

describe("TC-API-005-209 errors carry no details and the responses are not cacheable (SPEC-110 §20, SEC-API-029)", () => {
  const refusals: [string, () => Promise<Response>, number, string][] = [
    [
      "409",
      () => eligibilityRig({ principal: () => principalRow("no_profile") }).post(mixedBody()),
      409,
      "STATE_CONFLICT",
    ],
    ["400", () => eligibilityRig().post({}), 400, "VALIDATION_FAILED"],
    [
      "503",
      async () => {
        const r = eligibilityRig();
        r.store.inject("FP.DB.INSIDE_STATEMENT");
        return r.post(mixedBody());
      },
      503,
      "DATABASE_TEMPORARY_FAILURE",
    ],
  ];
  it.each(refusals)(
    "TC-API-005-209 %s has details null and Cache-Control: private, no-store",
    async (_label, run, status, code) => {
      const res = await run();
      expect(res.status).toBe(status);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const error = await errorOf(res);
      expect(error.code).toBe(code);
      expect(error.details).toBeNull();
    },
  );

  it("TC-API-005-209 a success, a 401 and a 409 are not stored by a shared cache: private, no-store, and no Etag, Last-Modified or Expires", async () => {
    const guest = eligibilityRig();
    const attempts = [
      await eligibilityRig().post(mixedBody()),
      await guest.send("/api/v1/self/purchases/eligibility", {
        method: "POST",
        headers: { Origin: WEB, "Content-Type": "application/json" },
        body: JSON.stringify(mixedBody()),
      }),
      await eligibilityRig({ principal: () => principalRow("no_profile") }).post(mixedBody()),
    ];
    expect(attempts.map((res) => res.status)).toEqual([200, 401, 409]);
    for (const res of attempts) {
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      for (const header of ["Etag", "Last-Modified", "Expires"])
        expect(res.headers.get(header), header).toBeNull();
    }
  });
});

describe("TC-API-005-209 a foreign Origin is refused before anything is read (SPEC-140 §29.2, SEC-API-029)", () => {
  it("TC-API-005-209 an Origin that is not the configured one is 403 AUTHORIZATION_DENIED with details null, and neither the Principal source nor the store is called", async () => {
    for (const origin of ["https://evil.example.com", "null", "http://web.example.test"]) {
      const r = eligibilityRig();
      const res = await r.post(mixedBody(), { Origin: origin });
      expect(res.status, origin).toBe(403);
      const error = await errorOf(res);
      expect(error.code, origin).toBe("AUTHORIZATION_DENIED");
      expect(error.details, origin).toBeNull();
      expect(res.headers.get("Access-Control-Allow-Origin"), origin).toBeNull();
      expect(r.principalReads(), origin).toBe(0);
      expect(r.store.calls, origin).toEqual([]);
    }
  });
});
